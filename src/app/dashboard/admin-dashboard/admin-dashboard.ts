import { ChangeDetectionStrategy, Component, ElementRef, HostListener, computed, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, ActivatedRouteSnapshot, NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { EMPTY, interval, timer } from 'rxjs';
import { catchError, filter, map, startWith, switchMap } from 'rxjs/operators';

import { AuthService,FEATURE } from '../../services/auth';
import { ADMIN_MENU, AdminMenuItem, isMenuVisible } from '../../config/admin-menu';
import { PackageService } from '../../services/package.service';
import { RolePageState } from '../../services/role.service';
import { Location } from '@angular/common';   


/** One item of the header breadcrumb. `link: null` = not clickable (current page or plain parent). */
interface Breadcrumb {
  label: string;
  link: string[] | null;
  /** Query params for the link, e.g. { organize: '12' } to open "Organize Modules" of course 12. */
  queryParams?: Record<string, string>;
  /** true = plain text style (no pill), used for simple 2-level crumbs */
  plain?: boolean;
  /**
   * Click handler for crumbs that change in-page state instead of the URL
   * (e.g. "Role List" while on Permission / Assign List, which all share /admin-dashboard/role).
   */
  action?: () => void;
}

/** One row of the notifications panel. */
interface HeaderNotification {
  id: number;
  title: string;
  time: string;
  read: boolean;
}

/** One row of the messages panel. */
interface HeaderConversation {
  id: number;
  name: string;
  lastMessage: string;
  time: string;
}

/** One entry of the header search. */
interface SearchResult {
  label: string;
  link: AdminMenuItem['route'];
  keywords: string;
}

@Component({
  selector: 'app-admin-dashboard',
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  templateUrl: './admin-dashboard.html',
  styleUrl: './admin-dashboard.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AdminDashboard {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly activatedRoute = inject(ActivatedRoute);
  private readonly packagesApi = inject(PackageService);
  private readonly rolePageState = inject(RolePageState);


  private readonly location = inject(Location);
goBack(): void { this.location.back(); }

  // ---------- sidebar menu (role / package based) ----------
  /** Company's own ADMIN? (only they get Role Management, Subscription and the package countdown) */
  readonly isCompanyAdmin = this.auth.isCompanyAdmin;

  /**
   * The menu items this user may see:
   *  - Admin       -> Dashboard + Role + Subscription (always) + the menus their PACKAGE includes
   *  - Instructor / Learner / any role -> Dashboard + only the menus their ROLE grants
   * Recomputes by itself whenever the permissions change (see the refresh timer in the constructor).
   */
  readonly menuItems = computed(() => ADMIN_MENU.filter((item) => isMenuVisible(item, this.auth)));

  /** True when the current page is one of the item's extra routes (e.g. Learner Report -> "Report" menu). */
  isMenuActive(item: AdminMenuItem): boolean {
    if (!item.activeRoutes) {
      return false;
    }
    const path = this.currentUrl().split('#')[0].split('?')[0].replace(/\/$/, '');
    return item.activeRoutes.some((route) => path === `/admin-dashboard/${route}`);
  }

  constructor() {
    // Package / role can change while the page is open (expiry, role edited by the admin):
    // re-read the permissions every 5 minutes so menus update without logging in again.
    timer(5 * 60_000, 5 * 60_000)
      .pipe(
        switchMap(() => this.auth.refreshPermissions().pipe(catchError(() => EMPTY))),
        takeUntilDestroyed(),
      )
      .subscribe();

    // Online Users: tell the backend this browser is still open. Stops when the shell is destroyed
    // (logout / leaving); a closed browser simply stops sending and goes offline after 2 minutes.
    timer(0, 45_000)
      .pipe(
        switchMap(() => this.auth.sendHeartbeat().pipe(catchError(() => EMPTY))),
        takeUntilDestroyed(),
      )
      .subscribe();
  }




  // ---------- header: identity ----------
  // Single source of truth lives in AuthService (firstName + lastName, falls
  // back to email) - kept DRY instead of re-deriving it here.
  readonly displayName = this.auth.displayName;
  readonly roleLabel = computed(() => this.auth.user()?.role ?? '');
  /** Learners get "My Certificate" in the profile menu. */
  readonly isLearner = this.auth.isLearner;

  /** Short form for the header bar itself (limited width) - falls back to the
   *  full display name (e.g. the email) when firstName isn't available. */
  readonly headerName = computed(() => this.auth.user()?.firstName?.trim() || this.displayName());

  /** Two-letter avatar initials, e.g. "Maxx Doe" -> "MD". Safe against an empty/blank name. */
  readonly initials = computed(() => {
    const parts = this.displayName().trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    const first = parts[0].charAt(0);
    const last = parts.length > 1 ? parts[parts.length - 1].charAt(0) : '';
    return (first + last).toUpperCase();
  });

  // ---------- header: package "days left" countdown ----------
  /** Reads the admin's package expiry now and every 5 minutes (so an unassign / new assign shows without re-login). */
  private readonly subscription = toSignal(
    timer(0, 5 * 60_000).pipe(
      // Only the company ADMIN has a package of their own; the API rejects everyone else.
      switchMap(() => (!this.isCompanyAdmin() ? EMPTY :
        this.packagesApi.getMySubscription().pipe(
          map((s) => ({ s, fetchedAt: Date.now() })),
          catchError((err) => {
            console.error('my-subscription failed', err);
            return EMPTY;
          }),
        ))),
    ),
    { initialValue: null },
  );

  /** Ticks every second so the countdown re-renders. */
  private readonly nowMs = toSignal(
    interval(1000).pipe(map(() => Date.now()), startWith(Date.now())),
    { initialValue: Date.now() },
  );

  /** null = admin has no package (pill hidden). Example: { daysLabel: '05 days', hours: '120:00:00' }. */
  readonly packageCountdown = computed(() => {
    const data = this.subscription();
    const expiresAt = data?.s.expiresAt;
    if (!data || !expiresAt) return null;
    const { s, fetchedAt } = data;
    // expiresAt and serverTime are both server-clock values, so their difference is timezone-safe.
    const msLeftAtFetch = new Date(expiresAt).getTime() - new Date(s.serverTime).getTime();
    const msLeft = Math.max(0, msLeftAtFetch - (this.nowMs() - fetchedAt));
    const totalSeconds = Math.floor(msLeft / 1000);
    const days = Math.floor(totalSeconds / 86_400);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return {
      expired: msLeft <= 0,
      expiringSoon: msLeft > 0 && days < 3,
      packageName: s.packageName,
      daysLabel: `${pad(days)} ${days === 1 ? 'day' : 'days'}`,
      // Total hours (can pass 24, e.g. 120:00:00), then minutes and seconds.
      hours: `${pad(Math.floor(totalSeconds / 3600))}:${pad(Math.floor((totalSeconds % 3600) / 60))}:${pad(totalSeconds % 60)}`,
    };
  });

  // ---------- header: breadcrumb ----------
  /** Current URL, kept in sync on every completed navigation. */
  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map(event => event.urlAfterRedirects),
      startWith(this.router.url),
    ),
    { initialValue: this.router.url },
  );

  /**
   * Breadcrumb shown in the header, right after the logo.
   * Only pages that need one return items; every other page returns [] (nothing rendered).
   * To add another page later, add one more `if` here.
   */
  /** Admin and Learner dashboard home: the header shows just "Dashboard", and there is no "< Back". */
  protected readonly isHomePage = computed(() =>
    /^\/admin-dashboard(\/(admin|learner)-dashboard-home)?\/?$/.test(this.currentUrl().split('#')[0].split('?')[0]),
  );

  readonly breadcrumbs = computed<Breadcrumb[]>(() => {
    const [path, query = ''] = this.currentUrl().split('#')[0].split('?');
    const params = new URLSearchParams(query);
    const courseList = ['/admin-dashboard', 'courses'];

    // Admin / Learner dashboard home
    if (this.isHomePage()) {
      return [{ label: 'Dashboard', link: null, plain: true }];
    }

    // Reports (sidebar "Report"): Report > Course Report / Report > Learner Report
    if (/^\/admin-dashboard\/course-report\/?$/.test(path)) {
      return [
        { label: 'Report', link: null, plain: true },
        { label: 'Course Report', link: null, plain: true },
      ];
    }
    if (/^\/admin-dashboard\/learner-report\/?$/.test(path)) {
      return [
        { label: 'Report', link: null, plain: true },
        { label: 'Learner Report', link: null, plain: true },
      ];
    }

    // Organize Modules is reachable two ways: /courses?organize=:id and /courses/:id/organize
    const isOrganizeRoute = /^\/admin-dashboard\/courses\/\d+\/organize\/?$/.test(path);

    if (isOrganizeRoute || /^\/admin-dashboard\/courses\/?$/.test(path)) {
      if (isOrganizeRoute || params.has('organize')) {
        return [
          { label: 'Content Management', link: null, plain: true },
          { label: 'Course List', link: courseList, plain: true },
          { label: 'Organize Modules', link: null, plain: true },
        ];
      }
      return [
        { label: 'Content Management', link: null, plain: true },
        { label: 'Course List', link: null, plain: true },
      ];
    }

    // /admin-dashboard/courses/:courseId/enrollments
    if (/^\/admin-dashboard\/courses\/\d+\/enrollments\/?$/.test(path)) {
      return [
        { label: 'Course Module', link: courseList, plain: true },
        { label: 'Course List', link: courseList, plain: true },
        { label: 'Enrolled Course List', link: null, plain: true },
      ];
    }

    // Course Preview (/courses/:courseId/preview) and its content page (/courses/:courseId/sections/:sectionId/content)
    // Flow: Content Management > Course List > Organize Modules > Course Preview
    const previewMatch =
      /^\/admin-dashboard\/courses\/(\d+)\/preview\/?$/.exec(path) ??
      /^\/admin-dashboard\/courses\/(\d+)\/sections\/\d+\/content\/?$/.exec(path);
    if (previewMatch) {
  const crumbs: Breadcrumb[] = [
    { label: 'Content Management', link: null, plain: true },
    { label: 'Course List', link: courseList, plain: true },
  ];
  // "Organize Modules" only for roles that may open it (admin / instructor with Organize access).
  // A learner opening "Start Course" must not see it.
  if (this.auth.can(FEATURE.COURSE_ORGANIZE, 'update')) {
    crumbs.push({
      label: 'Organize Modules',
      link: courseList,
      queryParams: { organize: previewMatch[1] },
      plain: true,
    });
  }
  crumbs.push({ label: 'Course Preview', link: null, plain: true });
  return crumbs;
}

    // Learner "Attempt Quiz" (/courses/:courseId/sections/:sectionId/question-banks/:bankId/attempt)
    // Flow: Content Management > Course List > Course Preview > Quiz
    const quizMatch = /^\/admin-dashboard\/courses\/(\d+)\/sections\/\d+\/question-banks\/\d+\/attempt\/?$/.exec(path);
    if (quizMatch) {
      return [
        { label: 'Content Management', link: null, plain: true },
        { label: 'Course List', link: courseList, plain: true },
        { label: 'Course Preview', link: ['/admin-dashboard', 'courses', quizMatch[1], 'preview'], plain: true },
        { label: 'Quiz', link: null, plain: true },
      ];
    }

    // Ebook editor (/courses/:courseId/sections/:sectionId/ebook, or .../ebook/:ebookId to edit a saved one)
    // Flow: Content Management > Course List > Organize Modules > E-Book > Blank E-Book (new) / Edit E-Book (saved)
    const ebookMatch = /^\/admin-dashboard\/courses\/(\d+)\/sections\/\d+\/ebook(\/\d+)?\/?$/.exec(path);
    if (ebookMatch) {
      return [
        { label: 'Content Management', link: null, plain: true },
        { label: 'Course List', link: courseList, plain: true },
        { label: 'Organize Modules', link: courseList, queryParams: { organize: ebookMatch[1] }, plain: true },
        { label: 'E-Book', link: null, plain: true },
        { label: ebookMatch[2] ? 'Edit E-Book' : 'Blank E-Book', link: null, plain: true },
      ];
    }

    // Course Certificate (/courses/:courseId/certificate) - Organize Modules > Add Activity > Certificate
    // Flow: Content Management > Course List > Organize Modules > Certificate
    const certificateMatch = /^\/admin-dashboard\/courses\/(\d+)\/certificate\/?$/.exec(path);
    if (certificateMatch) {
      return [
        { label: 'Content Management', link: null, plain: true },
        { label: 'Course List', link: courseList, plain: true },
        { label: 'Organize Modules', link: courseList, queryParams: { organize: certificateMatch[1] }, plain: true },
        { label: 'Certificate', link: null, plain: true },
      ];
    }

    // Question Bank page (any route under /admin-dashboard that contains "question-bank" / "questionbank").
    // Flow: Content Management > Course List > Organize Modules > Question Bank
    if (/^\/admin-dashboard\/.*question-?bank/i.test(path)) {
      // Read courseId the same way the Question Bank page does: route param `courseId`, else ?courseId=.
      // (Reading the real route params works for ANY route shape, unlike parsing the URL text.)
      const courseId = this.findParam('courseId') ?? params.get('courseId');
      return [
        { label: 'Content Management', link: null, plain: true },
        { label: 'Course List', link: courseList, plain: true },
        {
          label: 'Organize Modules',
          link: courseList,
          queryParams: courseId ? { organize: courseId } : undefined,
          plain: true,
        },
        { label: 'Question Bank', link: null, plain: true },
      ];
    }

    if (/^\/admin-dashboard\/role\/?$/.test(path)) {
      const step = this.rolePageState.step();
      const crumbs: Breadcrumb[] = [
        { label: 'Content Management', link: null, plain: true },
        {
          label: 'Role List',
          link: null,
          action: step ? () => this.rolePageState.backToList() : undefined,
          plain: true,
        },
      ];
      if (step === 'permission') crumbs.push({ label: 'Permission', link: null, plain: true });
      if (step === 'assign') crumbs.push({ label: 'Assign List', link: null, plain: true });
      return crumbs;
    }

    // Edit Profile (/admin-dashboard/edit-profile)
    // Flow: Dashboard > Edit Profile
    if (/^\/admin-dashboard\/edit-profile\/?$/.test(path)) {
      return [
        { label: 'Dashboard', link: ['/admin-dashboard', 'admin-dashboard-home'], plain: true },
        { label: 'Edit Profile', link: null, plain: true },
      ];
    }


// 3. My Certificate breadcrumb
if (/^\/admin-dashboard\/my-certificate\/?$/.test(path)) {
  return [
    { label: 'Dashboard', link: ['/admin-dashboard', 'learner-dashboard-home'], plain: true },
    { label: 'Profile', link: null, plain: true },
    { label: 'My Certificate', link: null, plain: true },
  ];
}
    // Purchase History (/admin-dashboard/purchase-history) - learners
    // Flow: Dashboard > Purchase History
    if (/^\/admin-dashboard\/purchase-history\/?$/.test(path)) {
      return [
        { label: 'Dashboard', link: ['/admin-dashboard', 'learner-dashboard-home'], plain: true },
        { label: 'Purchase History', link: null, plain: true },
      ];
    }

    // Change Password (/admin-dashboard/change-password)
    // Flow: Dashboard > Change Password
    if (/^\/admin-dashboard\/change-password\/?$/.test(path)) {
      return [
        { label: 'Dashboard', link: ['/admin-dashboard', 'admin-dashboard-home'], plain: true },
        { label: 'Change Password', link: null, plain: true },
      ];
    }

        if (/^\/admin-dashboard\/settings\/?$/.test(path)) {
          const home = this.isLearner() ? 'learner-dashboard-home' : 'admin-dashboard-home';
          return [
            { label: 'Dashboard', link: ['/admin-dashboard', home], plain: true },
            { label: 'Settings', link: null, plain: true },
          ];
        }


    return [];
  });

  

  /** Finds a route param (e.g. `courseId`) anywhere in the activated route tree, falling back to the query string. */
  private findParam(name: string): string | null {
    const root = this.router.routerState.snapshot.root;
    let route: ActivatedRouteSnapshot | null = root;
    while (route) {
      const value = route.paramMap.get(name);
      if (value) return value;
      route = route.firstChild;
    }
    return root.queryParamMap.get(name);
  }

  // ---------- header: account dropdown ----------
  readonly accountMenuOpen = signal(false);
  private readonly accountMenu = viewChild<ElementRef<HTMLElement>>('accountMenu');

  @HostListener('document:click', ['$event'])
  closeAccountMenu(event: MouseEvent): void {
    const path = event.composedPath();
    const clickedOutside = (ref: ElementRef<HTMLElement> | undefined): boolean =>
      !!ref && !path.includes(ref.nativeElement);

    // Clicks inside a wrapper (toggle button / panel items) are handled by their own handlers.
    if (this.accountMenuOpen() && clickedOutside(this.accountMenu())) {
      this.accountMenuOpen.set(false);
    }
    if (this.openPanel() === 'notifications' && clickedOutside(this.notificationMenu())) {
      this.openPanel.set(null);
    }
    if (this.openPanel() === 'messages' && clickedOutside(this.messageMenu())) {
      this.openPanel.set(null);
    }
    if (this.searchOpen() && clickedOutside(this.searchBox())) {
      this.searchOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  closeHeaderPopups(): void {
    this.accountMenuOpen.set(false);
    this.openPanel.set(null);
    this.searchOpen.set(false);
  }

  logout(): void {
    this.auth.logout();
    void this.router.navigate(['/auth']);
  }

  // ---------- header: notifications panel ----------
  private readonly notificationMenu = viewChild<ElementRef<HTMLElement>>('notificationMenu');
  private readonly messageMenu = viewChild<ElementRef<HTMLElement>>('messageMenu');

  /** Which header popup is open (only one at a time). */
  readonly openPanel = signal<'notifications' | 'messages' | null>(null);

  // TODO: fill from the API once a notifications endpoint exists (newest first).
  readonly notifications = signal<HeaderNotification[]>([]);
  readonly showAllNotifications = signal(false);
  readonly visibleNotifications = computed(() =>
    this.showAllNotifications() ? this.notifications() : this.notifications().slice(0, 5),
  );
  readonly unreadNotifications = computed(() => this.notifications().filter((n) => !n.read).length);

  openNotifications(): void {
    this.showAllNotifications.set(false);
    this.openPanel.update((panel) => (panel === 'notifications' ? null : 'notifications'));
  }

  // ---------- header: messages panel ----------
  // TODO: fill from the API once the chat backend exists.
  readonly conversations = signal<HeaderConversation[]>([]);
  readonly chatNotice = signal('');

  openMessages(): void {
    this.chatNotice.set('');
    this.openPanel.update((panel) => (panel === 'messages' ? null : 'messages'));
  }

  startNewChat(): void {
    // TODO: open the chat screen once that feature ships.
    this.chatNotice.set('Chat is not available yet.');
  }

  openSettings(): void {
    // TODO: navigate to account/organization settings once that route exists.
  }

  // ---------- header: search ----------
  private readonly searchBox = viewChild<ElementRef<HTMLElement>>('searchBox');
  readonly searchTerm = signal('');
  readonly searchOpen = signal(false);

  /** Pages this user can open: their sidebar menus plus the profile menu pages. */
  private readonly searchItems = computed<SearchResult[]>(() => {
    const menus: SearchResult[] = this.menuItems().map((item) => ({
      label: item.label,
      link: item.route,
      keywords: `${item.label} ${item.title} ${item.activeRoutes?.join(' ') ?? ''}`,
    }));

    const page = (label: string, path: string): SearchResult => ({
      label,
      link: `/admin-dashboard/${path}`,
      keywords: label,
    });

    const account = [
      page('Edit Profile', 'edit-profile'),
      page('Settings', 'settings'),
      page('Change Password', 'change-password'),
    ];
    if (this.isLearner()) {
      account.push(page('My Certificate', 'my-certificate'), page('Purchase History', 'purchase-history'));
    }

    return [...menus, ...account];
  });

  readonly searchResults = computed(() => {
    const term = this.searchTerm().trim().toLowerCase();
    if (!term) return [];
    return this.searchItems().filter((item) => item.keywords.toLowerCase().includes(term));
  });

  onSearchInput(term: string): void {
    this.searchTerm.set(term);
    this.searchOpen.set(!!term.trim());
  }

  /** Enter key: open the first matching result. */
  onGlobalSearch(term: string): void {
    this.onSearchInput(term);
    const first = this.searchResults()[0];
    if (!first) return;
    const commands = Array.isArray(first.link) ? first.link : [first.link];
    void this.router.navigate(commands, { relativeTo: this.activatedRoute });
    this.clearSearch();
  }

  clearSearch(): void {
    this.searchTerm.set('');
    this.searchOpen.set(false);
  }
}