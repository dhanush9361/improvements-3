import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, Injectable, computed, inject, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { Observable, catchError, concat, map, of, switchMap, timer } from 'rxjs';

import {
  AdminDashboardData,
  AdminDashboardService,
  DashboardRange,
  DashboardSeries,
} from '../../services/admin-dashboard.service';
import { AuthService } from '../../services/auth';
import { countUp } from './count-up';

type SeriesKey = 'logins' | 'newSignups' | 'revenue';
type RoleKey = 'admins' | 'instructors' | 'learners';
type ChartKey = 'login' | 'revenue';

/** Optional "+12%" growth badge shown next to the legend totals (add `change` to DashboardSeries in the service). */
type SeriesWithChange = DashboardSeries & { change?: number | null };

type DashboardState =
  | { status: 'loading' }
  | { status: 'offline' }
  | { status: 'error'; message: string }
  | { status: 'loaded'; data: AdminDashboardData };

/** Longest range the backend accepts. */
const MAX_RANGE_DAYS = 366;
/** The range shown when the page opens: today and the 29 days before it. */
const DEFAULT_RANGE_DAYS = 30;

/** How often the dashboard reloads itself (the backend counts a user online for 2 minutes after a heartbeat). */
const REFRESH_MS = 30_000;

/** Width of the viewBox of the two area charts (see PLOT_* below). */
const VIEW_WIDTH = 600;

// Plot area inside the 600 x 340 viewBox of the two area charts (labels sit at y = 330).
const PLOT_LEFT = 55;
const PLOT_RIGHT = 590;
const PLOT_TOP = 20;
const PLOT_BOTTOM = 300;

/** Figma axes: 0 ... top in 6 equal steps (0, 500, 1k ... 3k / 0, 3k ... 18k). */
const AXIS_STEPS = 6;
const NICE_STEPS = [1, 2, 3, 5, 10];

// Donut (viewBox 300 x 300): ring from r = 54 to r = 126, 6px gap, 8px rounded corners.
const DONUT_CENTER = 150;
const DONUT_OUTER = 126;
const DONUT_INNER = 54;
const DONUT_GAP = 3;
const DONUT_CORNER = 8;



interface AxisScale {
  /** Highest tick - the value drawn at PLOT_TOP. */
  top: number;
  ticks: number[];
}

interface Point {
  x: number;
  y: number;
}

interface AxisLabel {
  index: number;
  label: string;
  x: number;
}

interface DonutSegment {
  key: RoleKey;
  label: string;
  color: string;
  /** Text colour that keeps the count readable on this segment. */
  textColor: string;
  path: string;
  delay: string;
  count: number;
  /** Centre of the ring segment - where the count is written. */
  labelX: number;
  labelY: number;
  showLabel: boolean;
}

interface ChartTip {
  index: number;
  x: number;
  /** Position inside the chart box, in percent (the SVG is drawn in a 600-wide viewBox). */
  left: number;
  /** Tooltip opens to the left of the pointer near the right edge. */
  flip: boolean;
  label: string;
}

interface LoginTip extends ChartTip {
  login: number;
  signup: number;
  loginY: number;
  signupY: number;
}

interface RevenueTip extends ChartTip {
  revenue: number;
  revenueY: number;
}

/** "Nice" axis: AXIS_STEPS equal steps (1 / 2 / 3 / 5 x 10^n) from 0 up to a value >= max. */
function buildScale(max: number, integersOnly: boolean): AxisScale {
  const safeMax = max > 0 ? max : 1;
  const rawStep = safeMax / AXIS_STEPS;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const normalized = rawStep / magnitude;
  let step = (NICE_STEPS.find((nice) => normalized <= nice) ?? 10) * magnitude;
  if (integersOnly) step = Math.max(1, Math.ceil(step));
  const ticks = Array.from({ length: AXIS_STEPS + 1 }, (_, index) => index * step);
  return { top: step * AXIS_STEPS, ticks };
}

/** Smooth line through the points (horizontal tangents, so the curve never dips below its data). */
function linePath(points: Point[]): string {
  if (!points.length) return '';
  const [first, ...rest] = points;
  const segments = rest.map((point, index) => {
    const previous = points[index];
    const middle = (previous.x + point.x) / 2;
    return ` C ${middle} ${previous.y}, ${middle} ${point.y}, ${point.x} ${point.y}`;
  });
  return `M ${first.x} ${first.y}${segments.join('')}`;
}

function areaPath(points: Point[]): string {
  if (!points.length) return '';
  const last = points[points.length - 1];
  return `${linePath(points)} L ${last.x} ${PLOT_BOTTOM} L ${points[0].x} ${PLOT_BOTTOM} Z`;
}

function polar(radius: number, degrees: number): Point {
  const radians = ((degrees - 90) * Math.PI) / 180; // 0deg = 12 o'clock, clockwise
  return {
    x: DONUT_CENTER + radius * Math.cos(radians),
    y: DONUT_CENTER + radius * Math.sin(radians),
  };
}

/**
 * Ring segment with rounded corners and a gap to its neighbours.
 * The shape is inset by DONUT_CORNER and the template strokes it with a (2 x DONUT_CORNER) round-joined
 * stroke in the same colour, which rounds every corner.
 */
function sectorPath(startDeg: number, endDeg: number, gapped: boolean): string {
  const outer = DONUT_OUTER - DONUT_CORNER;
  const inner = DONUT_INNER + DONUT_CORNER;

  if (endDeg - startDeg >= 359.99) {
    const ring = (radius: number): string =>
      `M ${DONUT_CENTER - radius} ${DONUT_CENTER} a ${radius} ${radius} 0 1 0 ${2 * radius} 0 a ${radius} ${radius} 0 1 0 ${-2 * radius} 0 Z`;
    return `${ring(outer)} ${ring(inner)}`;
  }

  // Each edge is a line parallel to the radial line, `offset` px inside the segment,
  // so the white gap between neighbours has the same width at every radius.
  const offset = (gapped ? DONUT_GAP / 2 : 0) + DONUT_CORNER;
  const toDeg = (rad: number): number => (rad * 180) / Math.PI;
  const outerPad = toDeg(Math.asin(offset / outer));
  const innerPad = toDeg(Math.asin(offset / inner));

  const outerFrom = startDeg + outerPad;
  const outerTo = endDeg - outerPad;
  const innerFrom = startDeg + innerPad;
  const innerTo = endDeg - innerPad;
  if (outerTo <= outerFrom || innerTo <= innerFrom) return '';

  const a = polar(outer, outerFrom);
  const b = polar(outer, outerTo);
  const c = polar(inner, innerTo);
  const d = polar(inner, innerFrom);
  const largeOuter = outerTo - outerFrom > 180 ? 1 : 0;
  const largeInner = innerTo - innerFrom > 180 ? 1 : 0;
  return `M ${a.x} ${a.y} A ${outer} ${outer} 0 ${largeOuter} 1 ${b.x} ${b.y} L ${c.x} ${c.y} A ${inner} ${inner} 0 ${largeInner} 0 ${d.x} ${d.y} Z`;
}

function dateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function dateAtUtc(year: number, monthIndex: number, day: number): Date {
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, monthIndex, day);
  return date;
}

function shiftDateKey(value: string, days: number): string {
  const [year, month, day] = value.split('-').map(Number);
  const date = dateAtUtc(year, month - 1, day + days);
  return date.toISOString().slice(0, 10);
}

function isValidDateKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = dateAtUtc(year, month - 1, day);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function formatDateLabel(value: string, includeYear: boolean): string {
  const [year, month, day] = value.split('-').map(Number);
  return new Intl.DateTimeFormat('en', {
    day: 'numeric',
    month: 'short',
    ...(includeYear ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  }).format(dateAtUtc(year, month - 1, day));
}

function daysBetween(range: DashboardRange): number {
  const [fromYear, fromMonth, fromDay] = range.from.split('-').map(Number);
  const [toYear, toMonth, toDay] = range.to.split('-').map(Number);
  const from = dateAtUtc(fromYear, fromMonth - 1, fromDay).getTime();
  const to = dateAtUtc(toYear, toMonth - 1, toDay).getTime();
  return Math.floor((to - from) / 86_400_000) + 1;
}


/** "2d 4h" / "5h 30m" / "45m" (the backend's format) -> minutes, null when it can't be read. */
function parseDurationMinutes(text: string | null | undefined): number | null {
  if (!text) return null;
  let minutes = 0;
  let matched = false;
  for (const [, amount, unit] of text.matchAll(/(\d+)\s*([dhm])/gi)) {
    matched = true;
    const value = Number(amount);
    minutes += unit.toLowerCase() === 'd' ? value * 1440 : unit.toLowerCase() === 'h' ? value * 60 : value;
  }
  return matched ? minutes : null;
}

/** Same wording as the backend: "2d 4h", "5h 30m", "45m". */
function formatDuration(totalMinutes: number): string {
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

const ROLE_COLORS: Record<RoleKey, { fill: string; text: string }> = {
  admins: { fill: '#a96bfa', text: '#ffffff' },
  instructors: { fill: '#ffcf5e', text: '#3d2f00' },
  learners: { fill: '#7b8fe6', text: '#ffffff' },
};

/**
 * Keeps the last loaded dashboard data while the app is open, so coming back from another
 * menu shows it immediately (fresh data is still fetched in the background).
 * `owner` is the logged-in user object: another login never sees the previous user's data.
 */
@Injectable({ providedIn: 'root' })
export class AdminDashboardCache {
  private owner: unknown = null;
  private readonly entries = new Map<string, AdminDashboardData>();

  get(owner: unknown, range: DashboardRange): AdminDashboardData | null {
    if (owner !== this.owner) return null;
    return this.entries.get(`${range.from}|${range.to}`) ?? null;
  }

  set(owner: unknown, range: DashboardRange, data: AdminDashboardData): void {
    if (owner !== this.owner) {
      this.entries.clear();
      this.owner = owner;
    }
    this.entries.set(`${range.from}|${range.to}`, data);
  }
}

@Component({
  selector: 'app-admin-dashboard-home',
  templateUrl: './admin-dashboard-home.html',
  styleUrl: './admin-dashboard-home.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(window:offline)': 'onNetworkOffline()',
    '(window:online)': 'onNetworkOnline()',
    '(document:click)': 'closeRangePicker()',
  },
})
export class AdminDashboardHome {
  private readonly auth = inject(AuthService);
  private readonly api = inject(AdminDashboardService);
  private readonly cache = inject(AdminDashboardCache);

  // ---------- greeting ----------
  readonly userName = computed(() => this.auth.user()?.firstName?.trim() || this.auth.displayName());

  // ---------- custom date range (the only filter) ----------
  /** Latest date that can be picked: there is no data in the future. */
  readonly today = dateKey(new Date());
  readonly fromDate = signal(shiftDateKey(this.today, -(DEFAULT_RANGE_DAYS - 1)));
  readonly toDate = signal(this.today);
  readonly draftFromDate = signal(this.fromDate());
  readonly draftToDate = signal(this.toDate());
  readonly rangePickerOpen = signal(false);
  private readonly online = signal(typeof navigator === 'undefined' || navigator.onLine);
  private readonly retryCount = signal(0);

  readonly selectedRangeLabel = computed(
    () => `${formatDateLabel(this.fromDate(), true)} - ${formatDateLabel(this.toDate(), true)}`,
  );

  /** Why the dates in the picker can't be applied ('' when they can). */
  readonly rangeError = computed(() => {
    const start = this.draftFromDate();
    const end = this.draftToDate();
    if (!start || !end) return '';
    if (!isValidDateKey(start) || !isValidDateKey(end)) return 'Enter valid dates.';
    if (start > end) return 'The end date must not be earlier than the start date.';
    if (end > this.today) return 'The end date cannot be in the future.';
    if (daysBetween({ from: start, to: end }) > MAX_RANGE_DAYS) {
      return `Choose a range of at most ${MAX_RANGE_DAYS} days.`;
    }
    return '';
  });

  readonly canApplyRange = computed(
    () => !!this.draftFromDate() && !!this.draftToDate() && !this.rangeError(),
  );

  toggleRangePicker(): void {
    this.draftFromDate.set(this.fromDate());
    this.draftToDate.set(this.toDate());
    this.rangePickerOpen.update((open) => !open);
  }

  onFromDateChange(event: Event): void {
    if (event.target instanceof HTMLInputElement) this.draftFromDate.set(event.target.value);
  }

  onToDateChange(event: Event): void {
    if (event.target instanceof HTMLInputElement) this.draftToDate.set(event.target.value);
  }

  applyRange(): void {
    if (!this.canApplyRange()) return;
    this.fromDate.set(this.draftFromDate());
    this.toDate.set(this.draftToDate());
    this.rangePickerOpen.set(false);
    this.clearHover();
  }

  cancelRange(): void {
    this.rangePickerOpen.set(false);
  }

  closeRangePicker(): void {
    this.rangePickerOpen.set(false);
  }

  onNetworkOffline(): void {
    this.online.set(false);
  }

  onNetworkOnline(): void {
    this.online.set(true);
  }

  retryDashboardLoad(): void {
    this.retryCount.update((count) => count + 1);
  }

  // ---------- data ----------
  private readonly request = computed(() => ({
    range: { from: this.fromDate(), to: this.toDate() } satisfies DashboardRange,
    online: this.online(),
    retryCount: this.retryCount(),
  }));

  private readonly state = toSignal(
    toObservable(this.request).pipe(
      switchMap((request) => {
        if (!request.online) return of<DashboardState>({ status: 'offline' });
        return concat(
          of<DashboardState>(this.cachedState(request.range)),
          timer(0, REFRESH_MS).pipe(
            switchMap(() =>
              this.loadState(request.range).pipe(
                catchError((error: unknown) => of(this.toErrorState(error))),
              ),
            ),
          ),
        );
      }),
    ),
    { initialValue: this.cachedState({ from: this.fromDate(), to: this.toDate() }) },
  );

  private readonly data = computed(() => {
    const state = this.state();
    return state.status === 'loaded' ? state.data : null;
  });

  /** Read by the template as a plain property: `dashboardData?.logins?.total`. */
  get dashboardData(): AdminDashboardData | null {
    return this.data();
  }

  get dashboardStatus(): DashboardState['status'] {
    return this.state().status;
  }

  get dashboardStateMessage(): string {
    const state = this.state();
    if (state.status === 'error') return state.message;
    if (state.status === 'offline') return 'Network connection unavailable. Check your connection and try again.';
    return 'Loading dashboard data...';
  }

  get canRetryDashboardLoad(): boolean {
    const status = this.state().status;
    return status === 'error' || status === 'offline';
  }

  hasChartData(key: SeriesKey): boolean {
    return (this.data()?.[key]?.values ?? []).some((value) => value > 0);
  }

  /** Growth badge ("+12%") next to a legend total; null when the API doesn't send one. */
  getChange(key: 'logins' | 'newSignups'): number | null {
    return (this.data()?.[key] as SeriesWithChange | undefined)?.change ?? null;
  }

  formatChange(value: number | null): string {
    if (value === null || Number.isNaN(value)) return '';
    const rounded = Number.isInteger(value) ? value : Number(value.toFixed(1));
    return `${rounded > 0 ? '+' : ''}${rounded}%`;
  }

  // ---------- x axis (not every label) ----------
  private readonly axisLabels = computed(() => {
    const data = this.data();
    const build = (series: DashboardSeries | undefined): AxisLabel[] => {
      const labels = series?.labels ?? [];
      const step = labels.length <= 8 ? 1 : Math.ceil(labels.length / 7);
      const last = labels.length - 1;
      return labels
        .map((label, index) => ({ index, label, x: this.xAt(index, labels.length) }))
        .filter(
          ({ index }) =>
            step === 1 ||
            index === 0 ||
            index === last || // the end of the range is always shown
            ((index + 1) % step === 0 && index >= 3 && last - index >= step / 2),
        );
    };
    return {
      logins: build(data?.logins),
      newSignups: build(data?.newSignups),
      revenue: build(data?.revenue),
    };
  });

  getVisibleLabels(key: SeriesKey): AxisLabel[] {
    return this.axisLabels()[key];
  }

  // ---------- Login's & Sign up's chart (both lines share one y-axis) ----------
  private readonly loginScale = computed(() => {
    const data = this.data();
    const max = Math.max(0, ...(data?.logins?.values ?? []), ...(data?.newSignups?.values ?? []));
    return buildScale(max, true);
  });

  private readonly revenueScale = computed(() => {
    const max = Math.max(0, ...(this.data()?.revenue?.values ?? []));
    return buildScale(max, max === 0); // no revenue: whole-number ticks 0 - 6
  });

  get loginTicks(): number[] {
    return this.loginScale().ticks;
  }

  get revenueTicks(): number[] {
    return this.revenueScale().ticks;
  }

  getLoginY(value: number): number {
    return this.yAt(value, this.loginScale());
  }

  getRevenueY(value: number): number {
    return this.yAt(value, this.revenueScale());
  }

  private readonly charts = computed(() => {
    const data = this.data();
    const loginScale = this.loginScale();
    const revenueScale = this.revenueScale();
    const plot = (series: DashboardSeries | undefined, scale: AxisScale): Point[] =>
      (series?.values ?? []).map((value, index, all) => ({
        x: this.xAt(index, all.length),
        y: this.yAt(value, scale),
      }));

    const logins = plot(data?.logins, loginScale);
    const signups = plot(data?.newSignups, loginScale);
    const revenue = plot(data?.revenue, revenueScale);
    return {
      loginPath: linePath(logins),
      loginAreaPath: areaPath(logins),
      signupPath: linePath(signups),
      signupAreaPath: areaPath(signups),
      revenuePath: linePath(revenue),
      revenueAreaPath: areaPath(revenue),
    };
  });

  get loginPath(): string {
    return this.charts().loginPath;
  }
  get loginAreaPath(): string {
    return this.charts().loginAreaPath;
  }
  get signupPath(): string {
    return this.charts().signupPath;
  }
  get signupAreaPath(): string {
    return this.charts().signupAreaPath;
  }
  get revenuePath(): string {
    return this.charts().revenuePath;
  }
  get revenueAreaPath(): string {
    return this.charts().revenueAreaPath;
  }

  // ---------- hover / touch / keyboard: value tooltip on the two area charts ----------
  private readonly hoverLogin = signal<number | null>(null);
  private readonly hoverRevenue = signal<number | null>(null);

  private labelFor(label: string): string {
    return this.data()?.granularity === 'WEEK' ? `Week of ${label}` : label;
  }

  readonly loginTip = computed<LoginTip | null>(() => {
    const index = this.hoverLogin();
    const data = this.data();
    if (index === null || !data || index < 0 || index >= data.logins.labels.length) return null;
    const x = this.xAt(index, data.logins.labels.length);
    const login = data.logins.values[index] ?? 0;
    const signup = data.newSignups.values[index] ?? 0;
    return {
      index,
      x,
      left: (x / VIEW_WIDTH) * 100,
      flip: x > VIEW_WIDTH * 0.62,
      label: this.labelFor(data.logins.labels[index]),
      login,
      signup,
      loginY: this.getLoginY(login),
      signupY: this.getLoginY(signup),
    };
  });

  readonly revenueTip = computed<RevenueTip | null>(() => {
    const index = this.hoverRevenue();
    const data = this.data();
    if (index === null || !data || index < 0 || index >= data.revenue.labels.length) return null;
    const x = this.xAt(index, data.revenue.labels.length);
    const revenue = data.revenue.values[index] ?? 0;
    return {
      index,
      x,
      left: (x / VIEW_WIDTH) * 100,
      flip: x > VIEW_WIDTH * 0.62,
      label: this.labelFor(data.revenue.labels[index]),
      revenue,
      revenueY: this.getRevenueY(revenue),
    };
  });

  /** Spoken version of the tooltip for keyboard / screen reader users. */
  readonly tipAnnouncement = computed(() => {
    const login = this.loginTip();
    if (login) return `${login.label}: ${login.login} logins, ${login.signup} sign ups`;
    const revenue = this.revenueTip();
    return revenue ? `${revenue.label}: revenue ${this.formatExact(revenue.revenue)}` : '';
  });

  private pointCount(chart: ChartKey): number {
    const data = this.data();
    return (chart === 'login' ? data?.logins?.labels.length : data?.revenue?.labels.length) ?? 0;
  }

  private setHover(chart: ChartKey, index: number | null): void {
    (chart === 'login' ? this.hoverLogin : this.hoverRevenue).set(index);
  }

  onChartPointer(event: PointerEvent, chart: ChartKey): void {
    const svg = event.currentTarget;
    const count = this.pointCount(chart);
    if (!(svg instanceof SVGSVGElement) || count === 0) return;
    const box = svg.getBoundingClientRect();
    if (box.width === 0) return;
    const x = ((event.clientX - box.left) / box.width) * VIEW_WIDTH;
    const ratio = (x - PLOT_LEFT) / (PLOT_RIGHT - PLOT_LEFT);
    const index = count <= 1 ? 0 : Math.min(count - 1, Math.max(0, Math.round(ratio * (count - 1))));
    this.setHover(chart, index);
  }

  onChartKey(event: KeyboardEvent, chart: ChartKey): void {
    const count = this.pointCount(chart);
    if (count === 0) return;
    const current = (chart === 'login' ? this.hoverLogin() : this.hoverRevenue()) ?? -1;
    let next: number | null;
    switch (event.key) {
      case 'ArrowRight':
        next = Math.min(count - 1, current + 1);
        break;
      case 'ArrowLeft':
        next = current < 0 ? count - 1 : Math.max(0, current - 1);
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = count - 1;
        break;
      case 'Escape':
        next = null;
        break;
      default:
        return;
    }
    event.preventDefault();
    this.setHover(chart, next);
  }

  clearChartHover(chart: ChartKey): void {
    this.setHover(chart, null);
  }

  private clearHover(): void {
    this.hoverLogin.set(null);
    this.hoverRevenue.set(null);
    this.hoverRole.set(null);
  }

  // ---------- user distribution donut ----------
  readonly roles: { key: RoleKey; label: string; bar: string }[] = [
    { key: 'admins', label: 'Admins', bar: 'bg-purple-500' },
    { key: 'instructors', label: 'Instructors', bar: 'bg-amber-400' },
    { key: 'learners', label: 'Learners', bar: 'bg-blue-500' },
  ];

  readonly hoverRole = signal<RoleKey | null>(null);

  private readonly roleCounts = computed<Record<RoleKey, number>>(() => {
    const distribution = this.data()?.userDistribution;
    return {
      admins: distribution?.admins ?? 0,
      instructors: distribution?.instructors ?? 0,
      learners: distribution?.learners ?? 0,
    };
  });

  private readonly totalUsers = computed(() => {
    const counts = this.roleCounts();
    return counts.admins + counts.instructors + counts.learners;
  });

  /** Whole-number percentages that always add up to 100 (largest-remainder rounding). */
  private readonly rolePercents = computed<Record<RoleKey, number>>(() => {
    const counts = this.roleCounts();
    const total = this.totalUsers();
    const result: Record<RoleKey, number> = { admins: 0, instructors: 0, learners: 0 };
    if (total === 0) return result;

    const keys: RoleKey[] = ['admins', 'instructors', 'learners'];
    const parts = keys.map((key) => {
      const exact = (counts[key] / total) * 100;
      return { key, floor: Math.floor(exact), remainder: exact - Math.floor(exact) };
    });
    const missing = 100 - parts.reduce((sum, part) => sum + part.floor, 0);
    [...parts]
      .sort((left, right) => right.remainder - left.remainder)
      .slice(0, missing)
      .forEach((part) => (part.floor += 1));
    parts.forEach((part) => (result[part.key] = part.floor));
    return result;
  });

  /** Numbers that count up whenever the data (re)loads. */
  private readonly shownCounts: Record<RoleKey, () => number> = {
    admins: countUp(computed(() => this.roleCounts().admins)),
    instructors: countUp(computed(() => this.roleCounts().instructors)),
    learners: countUp(computed(() => this.roleCounts().learners)),
  };
  private readonly shownPercents: Record<RoleKey, () => number> = {
    admins: countUp(computed(() => this.rolePercents().admins)),
    instructors: countUp(computed(() => this.rolePercents().instructors)),
    learners: countUp(computed(() => this.rolePercents().learners)),
  };
  private readonly shownTotal = countUp(this.totalUsers);

  private readonly donut = computed(() => {
    const counts = this.roleCounts();
    const entries = this.roles
      .map((role) => ({ ...role, count: counts[role.key] }))
      .filter((entry) => entry.count > 0);

    const total = entries.reduce((sum, entry) => sum + entry.count, 0);
    const middleRadius = (DONUT_OUTER + DONUT_INNER) / 2;
    let start = 0;
    const segments: DonutSegment[] = entries.map((entry, index) => {
      const sweep = (entry.count / total) * 360;
      const path = sectorPath(start, start + sweep, entries.length > 1);
      const centre = polar(middleRadius, start + sweep / 2);
      start += sweep;
      return {
        key: entry.key,
        label: entry.label,
        color: ROLE_COLORS[entry.key].fill,
        textColor: ROLE_COLORS[entry.key].text,
        path,
        delay: `${220 + index * 100}ms`,
        count: entry.count,
        labelX: centre.x,
        labelY: centre.y,
        showLabel: sweep >= 24,
      };
    });
    return { total, segments };
  });

  get hasUserDistribution(): boolean {
    return this.donut().total > 0;
  }

  get donutSegments(): DonutSegment[] {
    return this.donut().segments;
  }

  /** What the middle of the donut says: the total, or the hovered role. */
  readonly donutCenter = computed(() => {
    const role = this.hoverRole();
    if (role) {
      const info = this.roles.find((entry) => entry.key === role);
      return {
        title: info?.label ?? '',
        value: `${this.rolePercents()[role]}%`,
        subtitle: `${this.formatExact(this.roleCounts()[role])} users`,
      };
    }
    return { title: 'Total users', value: this.formatExact(Math.round(this.shownTotal())), subtitle: '' };
  });

  /** Percentage written on a donut segment (counts up). */
  getSegmentPercent(role: RoleKey): string {
    return `${Math.round(this.shownPercents[role]())}%`;
  }

  getRolePercentage(role: RoleKey): string {
    return this.hasUserDistribution ? `${Math.round(this.shownPercents[role]())}%` : '—';
  }

  getRoleCount(role: RoleKey): string {
    return this.data()?.userDistribution ? this.formatExact(Math.round(this.shownCounts[role]())) : '—';
  }

  setHoverRole(role: RoleKey | null): void {
    this.hoverRole.set(role);
  }

  // ---------- bubbles (completion rate, online users, learning time) ----------
  private readonly completionTarget = computed(() => this.data()?.courseCompletionRate ?? 0);
  private readonly shownCompletion = countUp(this.completionTarget);
  private readonly shownOnline = countUp(computed(() => this.data()?.onlineUsers ?? 0));
  private readonly learningMinutes = computed(() => parseDurationMinutes(this.data()?.averageLearningTime));
  private readonly shownLearningMinutes = countUp(computed(() => this.learningMinutes() ?? 0));

  get hasCourseCompletionRate(): boolean {
    return this.data()?.courseCompletionRate != null;
  }

  get hasOnlineUserCount(): boolean {
    return this.data()?.onlineUsers != null;
  }

  get hasAverageLearningTime(): boolean {
    return !!this.data()?.averageLearningTime;
  }

  /** Final values (for screen readers and tooltips). */
  getCourseCompletionDisplay(): string {
    return this.formatPercentage(this.data()?.courseCompletionRate);
  }

  getOnlineUsersDisplay(): string {
    return this.formatNumber(this.data()?.onlineUsers);
  }

  getAverageLearningTimeDisplay(): string {
    return this.data()?.averageLearningTime || '—';
  }

  /** Values as they count up on the bubbles. */
  getAnimatedCompletion(): string {
    const target = this.completionTarget();
    const shown = this.shownCompletion();
    return `${Number.isInteger(target) ? Math.round(shown) : shown.toFixed(1)}%`;
  }

  getAnimatedOnlineUsers(): string {
    return this.formatNumber(Math.round(this.shownOnline()));
  }

  getAnimatedLearningTime(): string {
    return this.learningMinutes() === null
      ? this.getAverageLearningTimeDisplay()
      : formatDuration(Math.round(this.shownLearningMinutes()));
  }

  // ---------- formatting ----------
  formatNumber(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return new Intl.NumberFormat('en', {
      notation: Math.abs(value) >= 10_000 ? 'compact' : 'standard',
      maximumFractionDigits: 1,
    }).format(value);
  }

  /** Full number (no K / M) with at most 2 decimals - for tooltips and counts. */
  formatExact(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return new Intl.NumberFormat('en', { maximumFractionDigits: 2 }).format(value);
  }

  formatPercentage(value: number | null | undefined): string {
    if (value === null || value === undefined || !Number.isFinite(value)) return '—';
    return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
  }

  // ---------- helpers ----------
  private xAt(index: number, count: number): number {
    return count <= 1
      ? (PLOT_LEFT + PLOT_RIGHT) / 2
      : PLOT_LEFT + (index / (count - 1)) * (PLOT_RIGHT - PLOT_LEFT);
  }

  private yAt(value: number, scale: AxisScale): number {
    return PLOT_BOTTOM - (Math.min(value, scale.top) / scale.top) * (PLOT_BOTTOM - PLOT_TOP);
  }

  /** The last data loaded for these dates, else "loading". */
  private cachedState(range: DashboardRange): DashboardState {
    const data = this.cache.get(this.auth.user(), range);
    return data ? { status: 'loaded', data } : { status: 'loading' };
  }

  /** Loads the dashboard for exactly the selected dates (the backend buckets them itself). */
  private loadState(range: DashboardRange): Observable<DashboardState> {
    const owner = this.auth.user();
    return this.api.getAdminDashboard(range).pipe(
      map((data): DashboardState => {
        this.cache.set(owner, range, data);
        return { status: 'loaded', data };
      }),
    );
  }

  private toErrorState(error: unknown): DashboardState {
    if (!this.online()) return { status: 'offline' };
    if (error instanceof HttpErrorResponse && error.status === 0) {
      return { status: 'error', message: 'Unable to connect to the Dashboard API. Please try again.' };
    }
    if (error instanceof HttpErrorResponse && error.status === 400) {
      const message = (error.error as { message?: string } | null)?.message;
      return { status: 'error', message: message || 'This date range is not valid. Please choose another.' };
    }
    return { status: 'error', message: 'Dashboard data could not be loaded. Please try again.' };
  }
}