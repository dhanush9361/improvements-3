import { CommonModule } from '@angular/common';
import { Component, HostListener, computed, effect, inject, signal, untracked } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs/operators';

import { CreateCourseModal } from '../pop-modals/create-course-modal/create-course-modal';
import { OrganizeSections } from '../organize-sections/organize-sections';
import {
  ALLOWED_THUMBNAIL_TYPES,
  Course,
  CourseFilter,
  CourseLevel,
  CourseRequest,
  CourseStatus,
  COURSE_CATEGORIES,
  COURSE_LEVELS,
  MAX_THUMBNAIL_BYTES,
} from '../course.model';
import { CourseManagementService } from '../../services/course-management.service';
import { CourseCheckoutService } from '../../services/course-checkout.service';
import { PurchaseHistoryService, invoiceDownloadError } from '../../services/purchase-history.service';

import { AuthService, FEATURE } from '../../services/auth';
import { environment } from '../../../environments/environment';

type DropdownName = 'filter';

/** Filters opened from the learner dashboard summary cards (?status=...). */
type DashboardFilter = 'enrolled' | 'completed' | 'inProgress' | 'notStarted';

/** NEW: learner-only filter (replaces Draft / Published / Archived, which a learner cannot use). */
type LearnerFilter = 'ALL' | 'IN_PROGRESS' | 'COMPLETED' | 'NOT_STARTED';

/** NEW: learner-only tabs: courses already enrolled in vs new courses to enroll in. */
type LearnerTab = 'my' | 'explore';

const DASHBOARD_FILTER_LABELS: Record<DashboardFilter, string> = {
  enrolled: 'My Enrolled Courses',
  completed: 'Completed Courses',
  inProgress: 'In Progress Courses',
  notStarted: 'Not Started Courses',
};

@Component({
  selector: 'app-course-management',
  // CHANGED: added OrganizeSections
  imports: [CommonModule, ReactiveFormsModule, CreateCourseModal, OrganizeSections],
  templateUrl: './course-management.html',
  styleUrl: './course-management.css',
})
export class CourseManagement {
  private readonly courseManagementService = inject(CourseManagementService);
  private readonly authService = inject(AuthService);
  private readonly fb = inject(FormBuilder);
  private readonly router = inject(Router);
  // NEW: hand-over to the course Payment page (paid courses)
  private readonly courseCheckout = inject(CourseCheckoutService);
  // NEW: used to keep the Organize screen in sync with the URL (?organize=<courseId>)
  private readonly route = inject(ActivatedRoute);
  readonly ddUsed = signal(false);

  // ---------- list state ----------
  readonly courses = signal<Course[]>([]);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly search = signal('');
  readonly courseFilter = signal<CourseFilter>('ALL');
  /** Admin / instructor filter options (unchanged). */
  readonly courseFilterOptions: CourseFilter[] = ['ALL', 'DRAFT', 'PUBLISHED', 'ARCHIVED',];
  /** NEW: learner filter options (progress based). */
  readonly learnerFilterOptions: LearnerFilter[] = ['ALL', 'IN_PROGRESS', 'COMPLETED', 'NOT_STARTED'];
  readonly learnerFilter = signal<LearnerFilter>('ALL');
  /** NEW: My Courses / Explore Courses tabs (learner only). */
  readonly learnerTabs: { key: LearnerTab; label: string; hint: string }[] = [
    { key: 'my', label: 'My Courses', hint: 'Courses you are already enrolled in' },
    { key: 'explore', label: 'Explore Courses', hint: 'New courses you can enroll in' },
  ];
  readonly learnerTab = signal<LearnerTab>('my');
  readonly openDropdown = signal<DropdownName | null>(null);
  // NEW: which course card's 3-dot menu is open
  readonly openCardMenuId = signal<number | null>(null);
  readonly successMessage = signal<string | null>(null);

  /** Shown after a successful course payment that issued an invoice: message + Download invoice button. */
  readonly paymentSuccess = signal<{ courseName: string; invoiceId: number; invoiceNumber: string } | null>(null);
  readonly invoiceDownloading = signal(false);
  readonly invoiceError = signal('');
  private readonly purchaseHistory = inject(PurchaseHistoryService);
  readonly permissionError = signal<string | null>(null);
  /** NEW: id of the course whose "Enroll" button is currently waiting for the server. */
  readonly enrollingCourseId = signal<number | null>(null);
  /** NEW: id of the course whose "Unenroll" request is waiting for the server. */
  readonly unenrollingCourseId = signal<number | null>(null);

  // ---------- filter coming from the dashboard cards ----------
  private readonly statusParam = toSignal(
    this.route.queryParamMap.pipe(map(params => params.get('status'))),
    { initialValue: null },
  );

  readonly dashboardFilter = computed<DashboardFilter | null>(() => {
    const value = this.statusParam();
    if (!value || !this.isLearner() || !Object.keys(DASHBOARD_FILTER_LABELS).includes(value)) return null;
    return value as DashboardFilter;
  });

  readonly dashboardFilterLabel = computed(() => {
    const filter = this.dashboardFilter();
    return filter ? DASHBOARD_FILTER_LABELS[filter] : null;
  });

  /** NEW: a dashboard card filter always works on the learner's own (enrolled) courses. */
  readonly effectiveTab = computed<LearnerTab>(() => (this.dashboardFilter() ? 'my' : this.learnerTab()));

  /** NEW: options shown in the filter dropdown: learners get progress filters, everyone else the status filters. */
  readonly filterOptions = computed<readonly string[]>(() =>
    this.isLearner() ? this.learnerFilterOptions : this.courseFilterOptions,
  );

  /** NEW: the filter that is currently selected (learner or admin). */
  readonly activeFilter = computed<string>(() => (this.isLearner() ? this.learnerFilter() : this.courseFilter()));

  /** NEW: progress filters only make sense for courses the learner is enrolled in, so Explore has no filter. */
  readonly showFilter = computed(() => !this.isLearner() || this.effectiveTab() === 'my');

  readonly filteredCourses = computed(() => {
    const term = this.search().trim().toLowerCase();
    const status = this.courseFilter();
    const dashboardFilter = this.dashboardFilter();
    const learner = this.isLearner();
    const tab = this.effectiveTab();
    const progressFilter = this.learnerFilter();
    return this.courses().filter(course => {
      const matchesSearch = !term || course.name.toLowerCase().includes(term);
      const matchesFilter = learner
        ? this.matchesLearnerFilter(course, tab, progressFilter)
        : status === 'ALL' || course.status === status;
      return matchesSearch && matchesFilter && this.matchesDashboardFilter(course, dashboardFilter);
    });
  });

  // ---------- permissions (set per role in Role Management; the server enforces the same rules) ----------
  readonly isAdmin = computed(() => this.authService.user()?.role === 'ADMIN');
  readonly canCreate = computed(() => this.authService.can(FEATURE.COURSE_CREATE, 'create'));
  readonly canEdit = computed(() => this.authService.can(FEATURE.COURSE_CREATE, 'update'));
  readonly canDelete = computed(() => this.authService.can(FEATURE.COURSE_CREATE, 'delete'));
  readonly canOrganize = computed(() => this.authService.can(FEATURE.COURSE_ORGANIZE, 'update'));
  readonly canSeeEnrollments = computed(() => this.authService.can(FEATURE.ENROLLED_LIST, 'read'));
  /** Anything beyond looking at the list gives the admin-style cards. Mirrors CourseService.getVisibleCourses. */
  readonly canManage = computed(
    () => this.canCreate() || this.canEdit() || this.canDelete() || this.canOrganize(),
  );
  /** Read-only users (learners): only their enrolled courses, each with a "Start course" button. */
  readonly isLearner = computed(() => !this.canManage());
  /**
   * Mirrors CourseService.getVisibleCourses: without "read" on Course List (and no manage rights) the API
   * answers 403. The Course Management menu can be ON with every action OFF, so the list is then simply empty.
   */
  private readonly canViewList = computed(
    () =>
      this.authService.isLearner() ||
      this.authService.can(FEATURE.COURSE_LIST, 'read') ||
      this.canManage(),
  );

  // ---------- organize (sections) state ----------
  // CHANGED: replaces the old contentEditorOpen / editorCourse pair.
  readonly organizingCourse = signal<Course | null>(null);

  /** NEW: course id from the URL (?organize=<id>), or null when the Organize screen is closed. */
  private readonly organizeId = toSignal(
    this.route.queryParamMap.pipe(map(params => Number(params.get('organize')) || null)),
    { initialValue: null },
  );

  // ---------- create/edit/view modal state (rendered via <app-create-course-modal>) ----------
  readonly modalOpen = signal(false);
  readonly editingCourse = signal<Course | null>(null);
  readonly viewingCourse = signal<Course | null>(null);
  readonly categories = COURSE_CATEGORIES;
  readonly instructors = signal<{ id: number; name: string; email?: string }[]>([]);
  readonly levels = signal<CourseLevel[]>(COURSE_LEVELS);
  readonly lookupLoading = signal(false);
  readonly lookupError = signal<string | null>(null);
  readonly submitting = signal(false);
  readonly thumbnailPreview = signal<string | null>(null);
  readonly thumbnailError = signal<string | null>(null);
  readonly formError = signal<string | null>(null);
  private selectedThumbnailFile: File | null = null;
  private thumbnailPreviewUrl: string | null = null;

  readonly form = this.fb.group({
    name: ['', [Validators.required, Validators.minLength(3), Validators.maxLength(100)]],
    description: ['', [Validators.maxLength(1000)]],
    categoryId: [null as number | null, Validators.required],
    instructorId: [null as number | null, Validators.required],
    level: ['' as CourseLevel | '', Validators.required],
    status: ['' as CourseStatus | '', Validators.required],
    // NEW: Free / Paid + price in USD. `paid` must stay BEFORE `price` (see the valueChanges handler in the constructor).
    paid: [false],
    price: [null as number | null],
  });

  // ---------- confirmation dialog state (delete / discard-unsaved-changes) ----------
  readonly confirmOpen = signal(false);
  readonly confirmTitle = signal('');
  readonly confirmMessage = signal('');
  readonly deleteTarget = signal<Course | null>(null);
  /** NEW: course the learner is about to leave (confirmation dialog). */
  readonly unenrollTarget = signal<Course | null>(null);

  constructor() {
    // NEW: coming back from the course Payment page after a successful payment.
    if (history.state?.enrolled === true) {
      const state = history.state as { courseName?: string; invoiceId?: number | null; invoiceNumber?: string | null };
      if (state.invoiceId && state.invoiceNumber) {
        this.paymentSuccess.set({
          courseName: state.courseName ?? '',
          invoiceId: state.invoiceId,
          invoiceNumber: state.invoiceNumber,
        });
        // read once: a refresh or the back button must not show it again
        history.replaceState({ ...history.state, enrolled: undefined, invoiceId: undefined, invoiceNumber: undefined }, '');
      } else {
        this.successMessage.set('Payment successful. You are enrolled - you can start the course now.');
        setTimeout(() => this.successMessage.set(null), 4000);
      }
    }

    // NEW: the URL is the source of truth for the Organize screen.
    // ?organize=<id> opens it, no param closes it (header breadcrumb / browser back).
    effect(() => {
      const id = this.organizeId();
      const course = id ? this.courses().find(c => c.id === id) ?? null : null;
      untracked(() => this.organizingCourse.set(course));
    });

    // NEW: price is only required (and must be > 0) while the course is Paid; Free clears it.
    this.form.controls.paid.valueChanges.subscribe(paid => {
      const price = this.form.controls.price;
      if (paid) {
        price.setValidators([Validators.required, Validators.min(0.01), Validators.max(99999999)]);
      } else {
        price.clearValidators();
        price.setValue(null, { emitEvent: false });
      }
      price.updateValueAndValidity();
    });

    // Re-read the role's permissions so a change made by the admin shows up without logging in again.
    this.authService.refreshPermissions().subscribe({
      error: () => {
        /* keep the permissions saved at login */
      },
    });
    this.loadCourses();
  }

  // ---------- list loading ----------
  loadCourses(): void {
    this.loadError.set(null);
    if (!this.canViewList()) {
      this.courses.set([]);
      this.loading.set(false);
      return;
    }
    this.loading.set(true);
    this.courseManagementService.getAllCourses().subscribe({
      next: courses => {
        this.courses.set(courses);
        this.loading.set(false);
        // CHANGED: if the Organize screen is open, refresh its course with the edited data
        const organizing = this.organizingCourse();
        if (organizing) {
          const fresh = courses.find(c => c.id === organizing.id);
          if (fresh) this.organizingCourse.set(fresh);
        }
      },
      error: (err: Error) => {
        // SRS Edge Case #4/#5: connection lost / server unavailable → show error, allow retry.
        this.loadError.set(err.message);
        this.loading.set(false);
      },
    });
  }

  updateSearch(value: string): void {
    this.search.set(value);
  }

  toggleDropdown(name: DropdownName): void {
    this.openDropdown.update(current => (current === name ? null : name));
  }

  /** NEW: 3-dot button on a course card. */
  toggleCardMenu(courseId: number, event: Event): void {
    event.stopPropagation(); // otherwise the document click handler would close it immediately
    this.openCardMenuId.update(current => (current === courseId ? null : courseId));
  }

  /** CHANGED: works for both filter sets (learner progress filters / admin status filters). */
  selectCourseFilter(option: string): void {
    if (this.isLearner()) {
      this.learnerFilter.set(option as LearnerFilter);
    } else {
      this.courseFilter.set(option as CourseFilter);
    }
    this.openDropdown.set(null);
  }

  /** NEW: "IN_PROGRESS" -> "In Progress", "ALL" -> "All". */
  filterLabel(option: string): string {
    return option
      .split('_')
      .map(word => word.charAt(0) + word.slice(1).toLowerCase())
      .join(' ');
  }

  /** NEW: My Courses / Explore Courses tab. The progress filter only belongs to My Courses, so it is reset. */
  setLearnerTab(tab: LearnerTab): void {
    this.learnerTab.set(tab);
    this.learnerFilter.set('ALL');
    this.openDropdown.set(null);
  }

  /** Removes the dashboard card filter and shows all courses again. */
  clearDashboardFilter(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { status: null },
      queryParamsHandling: 'merge',
    });
  }

  private matchesDashboardFilter(course: Course, filter: DashboardFilter | null): boolean {
    if (!filter) return true;
    const progress: string = course.enrollmentStatus ?? 'NOT_STARTED';
    if (filter === 'completed') return progress === 'COMPLETED';
    if (!course.enrolled) return false;
    if (filter === 'inProgress') return progress === 'IN_PROGRESS';
    if (filter === 'notStarted') return progress === 'NOT_STARTED';
    return true; // 'enrolled'
  }

  /** NEW: learner list = tab (enrolled or not) + progress filter (only on My Courses). */
  private matchesLearnerFilter(course: Course, tab: LearnerTab, filter: LearnerFilter): boolean {
    if (tab === 'explore') return !course.enrolled;
    if (!course.enrolled) return false;
    const progress: string = course.enrollmentStatus ?? 'NOT_STARTED';
    switch (filter) {
      case 'IN_PROGRESS':
        return progress === 'IN_PROGRESS';
      case 'COMPLETED':
        return progress === 'COMPLETED';
      case 'NOT_STARTED':
        return progress === 'NOT_STARTED';
      default:
        return true; // ALL
    }
  }

  /** NEW: heading of the empty list (search / filter / tab aware). */
  emptyTitle(): string {
    if (this.search()) return 'No courses found.';
    if (this.activeFilter() !== 'ALL' || this.dashboardFilter()) return 'No courses available for the selected filter.';
    if (this.isLearner()) return this.effectiveTab() === 'my' ? 'No enrolled courses yet' : 'No new courses available';
    return 'No courses yet';
  }

  /** NEW: sub text of the empty list. */
  emptyMessage(): string {
    if (this.search()) return 'Try a different search.';
    if (this.activeFilter() !== 'ALL' || this.dashboardFilter()) return 'Try selecting a different filter.';
    if (this.isLearner()) {
      return this.effectiveTab() === 'my'
        ? 'Open Explore Courses to find a course and enroll in it.'
        : 'You are enrolled in every available course, or no new courses have been published yet.';
    }
    return 'Create your first course to get started.';
  }

  @HostListener('document:click')
  closeFilterDropdown(): void {
    this.openDropdown.set(null);
    this.openCardMenuId.set(null); // NEW: click anywhere else closes the card menu
  }

  // ---------- unsaved-changes guard (SRS Edge Cases #2, #3, #7) ----------
  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.modalOpen() && this.form.dirty && !this.viewingCourse()) {
      event.preventDefault();
      event.returnValue = '';
    }
  }



  // ---------- organize (sections) ----------
  /** NEW: edit (pencil) icon on a course card opens the Organize screen. */
  openOrganize(course: Course): void {
    this.organizingCourse.set(course);
    // CHANGED: also put it in the URL so the header breadcrumb can show "Organize Modules"
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { organize: course.id },
      queryParamsHandling: 'merge',
    });
  }

  /** NEW: Back button inside the Organize screen (also used when the header "Course List" crumb is clicked). */
  closeOrganize(): void {
    this.organizingCourse.set(null);
    // CHANGED: remove ?organize from the URL
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { organize: null },
      queryParamsHandling: 'merge',
    });
  }

  /**
   * NEW: "Edit course details" link inside the Organize screen → open the edit-course modal.
   * CHANGED: the Organize screen stays open behind the modal, so closing / saving the modal
   * returns the user to the same sections page instead of the course list.
   */
  editFromOrganize(): void {
    const course = this.organizingCourse();
    if (!course) return;
    // a role without "update" on Create Course can look at the course, not change it
    if (this.canEdit()) this.openEditModal(course);
    else this.openViewModal(course);
  }

  // ---------- create / edit / view ----------
  openCreateModal(): void {
    this.editingCourse.set(null);
    this.viewingCourse.set(null);
    this.resetForm();
    this.modalOpen.set(true);
    this.loadLookups();
  }

  openEditModal(course: Course): void {
    this.editingCourse.set(course);
    this.viewingCourse.set(null);
    this.patchForm(course);
    this.modalOpen.set(true);
    this.loadLookups();
  }

  openViewModal(course: Course): void {
    this.editingCourse.set(null);
    this.viewingCourse.set(course);
    this.patchForm(course);
    this.modalOpen.set(true);
    // View mode shows the names the backend already resolved (see selectedCategoryName /
    // selectedInstructorName in CreateCourseModal), so lookups aren't strictly required —
    // but loading them keeps behavior consistent if the user flips into Edit from here later.
    this.loadLookups();
  }

  loadLookups(): void {
    this.lookupLoading.set(true);
    this.lookupError.set(null);
    this.courseManagementService.getActiveInstructors().subscribe({
      next: instructors => {
        this.instructors.set(instructors);
        this.lookupLoading.set(false);
      },
      error: (err: Error) => {
        this.lookupError.set(err.message);
        this.lookupLoading.set(false);
      },
    });
  }

  selectCategory(id: number): void {
    this.form.controls.categoryId.setValue(id);
    this.form.controls.categoryId.markAsDirty();
  }

  selectInstructor(id: number): void {
    this.form.controls.instructorId.setValue(id);
    this.form.controls.instructorId.markAsDirty();
  }

  selectLevel(level: CourseLevel): void {
    this.form.controls.level.setValue(level);
    this.form.controls.level.markAsDirty();
  }

  onThumbnailSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    this.thumbnailError.set(null);

    if (!file) {
      this.clearThumbnail();
      return;
    }
    // Field List #4 validation rules.
    if (!ALLOWED_THUMBNAIL_TYPES.includes(file.type)) {
      this.thumbnailError.set('Invalid file format.');
      input.value = '';
      return;
    }
    if (file.size > MAX_THUMBNAIL_BYTES) {
      this.thumbnailError.set('File size exceeds 5 MB');
      input.value = '';
      return;
    }

    this.selectedThumbnailFile = file;
    this.form.markAsDirty();
    if (this.thumbnailPreviewUrl) URL.revokeObjectURL(this.thumbnailPreviewUrl);
    this.thumbnailPreviewUrl = URL.createObjectURL(file);
    this.thumbnailPreview.set(this.thumbnailPreviewUrl);
  }

  private clearThumbnail(): void {
    this.selectedThumbnailFile = null;
    if (this.thumbnailPreviewUrl) URL.revokeObjectURL(this.thumbnailPreviewUrl);
    this.thumbnailPreviewUrl = null;
    this.thumbnailPreview.set(null);
  }

  /** NEW: × next to the thumbnail file name in the modal -> remove the selected image. */
  removeThumbnail(): void {
    this.clearThumbnail();
    this.thumbnailError.set(null);
    this.form.markAsDirty();
  }

  saveCourse(): void {
    // SRS Edge Case #1: "user clicks Save Course multiple times" → process only the first.
    if (this.submitting()) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.submitting.set(true);
    this.formError.set(null);

    const isPaid = !!this.form.value.paid;
    const request: CourseRequest = {
      name: this.form.value.name!.trim(),
      description: this.form.value.description || null,
      categoryId: this.form.value.categoryId!,
      instructorId: this.form.value.instructorId!,
      level: this.form.value.level as CourseLevel,
      status: this.form.value.status as CourseStatus,
      // NEW: a free course always sends price 0 (the backend enforces the same rule)
      paid: isPaid,
      price: isPaid ? Number(this.form.value.price) : 0,
    };

    const editing = this.editingCourse();
    const request$ = editing
      ? this.courseManagementService.updateCourse(editing.id, request, this.selectedThumbnailFile)
      : this.courseManagementService.createCourse(request, this.selectedThumbnailFile);

    request$.subscribe({
      next: () => {
        this.submitting.set(false);
        this.successMessage.set(editing ? 'Course updated successfully.' : 'Course created successfully.');
        setTimeout(() => this.successMessage.set(null), 4000);
        this.closeModal();
        this.loadCourses();
      },
      error: (err: Error) => {
        this.submitting.set(false);
        // SRS Field List #1 / Edge Case #6: duplicate course name, surfaced on the field itself.
        if (/already exists/i.test(err.message)) {
          this.form.controls.name.setErrors({ duplicate: true });
          this.form.controls.name.markAsTouched();
          return;
        }
        // Anything else (server error, lost connection) → generic, retryable banner
        // (SRS Edge Cases #4 and #5).
        this.formError.set(err.message);
      },
    });
  }

  // ---------- close / discard-changes confirmation ----------
  requestClose(): void {
    if (this.form.dirty && !this.viewingCourse()) {
      this.deleteTarget.set(null);
      this.unenrollTarget.set(null);
      this.confirmTitle.set('Discard unsaved changes?');
      this.confirmMessage.set('You have unsaved changes. Are you sure you want to close without saving?');
      this.confirmOpen.set(true);
      return;
    }
    this.closeModal();
  }

  private closeModal(): void {
    this.modalOpen.set(false);
    this.editingCourse.set(null);
    this.viewingCourse.set(null);
    this.resetForm();
    this.clearThumbnail();
    this.formError.set(null);
  }

  private resetForm(): void {
    this.form.reset({
      name: '',
      description: '',
      categoryId: null,
      instructorId: null,
      level: '',
      status: '',
      paid: false,
      price: null,
    });
    this.form.markAsPristine();
  }

  private patchForm(course: Course): void {
    this.form.reset({
      name: course.name,
      description: course.description ?? '',
      categoryId: course.categoryId,
      instructorId: course.instructorId,
      level: course.level,
      status: course.status,
      // NEW: a free course shows an empty price box
      paid: course.paid,
      price: course.paid ? course.price : null,
    });
    // FIXED: course.thumbnailUrl is a backend-relative path (e.g. "/uploads/thumbnails/x.png").
    // Feeding that straight into an <img> would resolve against the Angular app's own origin,
    // not the API's — resolveThumbnailUrl() prefixes it with the backend's base URL instead.
    this.thumbnailPreview.set(this.resolveThumbnailUrl(course.thumbnailUrl));
    this.selectedThumbnailFile = null;
    this.form.markAsPristine();
  }

  // ---------- delete ----------
  requestDelete(course: Course): void {
    this.deleteTarget.set(course);
    this.unenrollTarget.set(null);
    this.confirmTitle.set('Delete this course?');
    this.confirmMessage.set(`"${course.name}" will be permanently removed. This action cannot be undone.`);
    this.confirmOpen.set(true);
  }

  answerConfirmation(confirmed: boolean): void {
    const target = this.deleteTarget();
    const leaving = this.unenrollTarget();
    this.confirmOpen.set(false);

    if (!confirmed) {
      this.deleteTarget.set(null);
      this.unenrollTarget.set(null);
      return;
    }

    // NEW: learner confirmed "Unenroll"
    if (leaving) {
      this.unenrollTarget.set(null);
      this.unenrollFromCourse(leaving);
      return;
    }

    if (target) {
      this.courseManagementService.deleteCourse(target.id).subscribe({
        next: () => {
          this.successMessage.set('Course deleted successfully.');
          setTimeout(() => this.successMessage.set(null), 4000);
          this.deleteTarget.set(null);
          this.loadCourses();
        },
        error: (err: Error) => {
          this.loadError.set(err.message);
          this.deleteTarget.set(null);
        },
      });
      return;
    }

    // No delete target → this was the "discard unsaved changes" confirmation.
    this.closeModal();
  }

  // ---------- display helpers ----------
  cardThumbnail(course: Course): string | null {
    return this.resolveThumbnailUrl(course.thumbnailUrl);
  }

  /**
   * NEW: thumbnailUrl comes back from the backend as a relative path like
   * "/uploads/thumbnails/abc.png" — that only resolves correctly if it's fetched
   * from the API's own origin, not the Angular app's origin (they're different
   * ports/hosts in dev, and can be different domains in prod). A blob: URL (used
   * for a freshly-picked, not-yet-uploaded thumbnail) or an already-absolute
   * http(s) URL is passed through untouched.
   */
  private resolveThumbnailUrl(thumbnailUrl: string | null | undefined): string | null {
    if (!thumbnailUrl) return null;
    if (thumbnailUrl.startsWith('blob:') || /^https?:\/\//i.test(thumbnailUrl)) {
      return thumbnailUrl;
    }
    return `${environment.apiBaseUrl}${thumbnailUrl}`;
  }

  levelLabel(level: CourseLevel): string {
    return level.charAt(0) + level.slice(1).toLowerCase();
  }

  courseStatusLabel(status: CourseStatus): string {
    return status.charAt(0) + status.slice(1).toLowerCase();
  }

  /** NEW: "Paid $ 100" / "Free $ 0" pill text shown on the course card. */
  priceLabel(course: Course): string {
    return course.paid ? `Paid $ ${course.price}` : 'Free $ 0';
  }

  /** NEW: Paid = yellow, Free = green. */
  priceBadgeClasses(course: Course): string {
    return course.paid ? 'bg-amber-400' : 'bg-green-500';
  }

  /** NEW: Beginner = 1 dot, Intermediate = 2, Advanced = 3 (the green/white dots next to the level). */
  levelDots(level: CourseLevel): number {
    return level === 'ADVANCED' ? 3 : level === 'INTERMEDIATE' ? 2 : 1;
  }

  /** NEW: learner finished this course (backend sends enrollmentStatus = COMPLETED). */
  isCompleted(course: Course): boolean {
    return course.enrollmentStatus === 'COMPLETED';
  }

  /** NEW: colour of the bar under a card: teal = View / Enroll, blue = enrolled, purple = completed. */
  cardBarClass(course: Course): string {
    if (this.canManage()) return 'bg-[#61b7c5]';
    if (this.isCompleted(course)) return 'bg-[#a15cf6]';
    if (course.enrolled) return 'bg-[#6f84d9]';
    return 'bg-[#61b7c5]';
  }

  /**
   * NEW: background color for the status pill shown on the card (matches the Figma's
   * Draft / Publish / Upcoming badges). We only have three real statuses on the backend
   * (DRAFT / PUBLISHED / ARCHIVED), so ARCHIVED gets a neutral slate color since the
   * Figma has no direct equivalent for it.
   */
  statusBadgeClasses(status: CourseStatus): string {
    switch (status) {
      case 'DRAFT':
        return 'bg-amber-500';
      case 'PUBLISHED':
        return 'bg-violet-600';
      case 'ARCHIVED':
        return 'bg-slate-500';
    }
    return 'bg-slate-500';
  }

  /** "Start course" on an ENROLLED learner's card: opens the course (sections -> content viewer). */
  startCourse(course: Course): void {
    try {
      // the course page reads the course from here (same hand-over the Organize "Show Preview" uses)
      sessionStorage.setItem(`course-preview:${course.id}`, JSON.stringify(course));
    } catch {
      // storage unavailable: the page still opens, it just cannot restore the course on refresh
    }
    void this.router.navigate(['/admin-dashboard', 'courses', course.id, 'preview']);
  }

  /** NEW: "Enroll" on a published course the learner is not enrolled in yet. The card then shows "Start course". */
  enrollInCourse(course: Course): void {
    if (this.enrollingCourseId() !== null) return;
    // NEW: PAID course -> go to the Payment page first; the learner is enrolled after a successful payment.
    // FREE course -> enroll directly (no payment step).
    if (course.paid) {
      this.permissionError.set(null);
      this.courseCheckout.start(course.id);
      void this.router.navigate(['/admin-dashboard', 'courses', course.id, 'payment']);
      return;
    }
    this.enrollingCourseId.set(course.id);
    this.permissionError.set(null);
    this.courseManagementService.selfEnroll(course.id).subscribe({
      next: () => {
        this.courses.update(list =>
          list.map(c => (c.id === course.id ? { ...c, enrolled: true, enrollmentStatus: 'NOT_STARTED' } : c)),
        );
        this.enrollingCourseId.set(null);
        this.successMessage.set('Enrolled successfully. You can start the course now.');
        setTimeout(() => this.successMessage.set(null), 4000);
      },
      error: (err: Error) => {
        this.enrollingCourseId.set(null);
        this.permissionError.set(err.message);
      },
    });
  }

  /** NEW: "Unenroll" on an enrolled learner's card -> ask first (progress is removed). */
  requestUnenroll(course: Course): void {
    this.deleteTarget.set(null);
    this.unenrollTarget.set(course);
    this.confirmTitle.set('Unenroll from this course?');
    this.confirmMessage.set(`You will lose access to "${course.name}" and your progress in it will be removed.`);
    this.confirmOpen.set(true);
  }

  private unenrollFromCourse(course: Course): void {
    if (this.unenrollingCourseId() !== null) return;
    this.unenrollingCourseId.set(course.id);
    this.permissionError.set(null);
    this.courseManagementService.selfUnenroll(course.id).subscribe({
      next: () => {
        this.courses.update(list =>
          list.map(c => (c.id === course.id ? { ...c, enrolled: false, enrollmentStatus: null } : c)),
        );
        this.unenrollingCourseId.set(null);
        this.successMessage.set('Unenrolled successfully.');
        setTimeout(() => this.successMessage.set(null), 4000);
      },
      error: (err: Error) => {
        this.unenrollingCourseId.set(null);
        this.permissionError.set(err.message);
      },
    });
  }

  // ---------- out-of-scope entry points (other features, not part of the Create Course SRS) ----------
  manageRoles(): void {
    this.router.navigate(['/access-permission/role-management']);
  }

  openEnrollments(courseId: number): void {
  this.router.navigate(['/admin-dashboard', 'courses', courseId, 'enrollments']);
}

  openQuestionBanks(courseId: number, moduleId: unknown): void {
    this.router.navigate(['/courses', courseId, 'question-banks'], { queryParams: { moduleId } });
  }

  /** Saves the invoice PDF of the purchase that was just paid. */
  downloadInvoice(): void {
    const success = this.paymentSuccess();
    if (!success || this.invoiceDownloading()) return;
    this.invoiceError.set('');
    this.invoiceDownloading.set(true);
    this.purchaseHistory.downloadInvoice(success.invoiceId, success.invoiceNumber).subscribe({
      next: () => this.invoiceDownloading.set(false),
      error: (err) => {
        this.invoiceDownloading.set(false);
        this.invoiceError.set(invoiceDownloadError(err));
      },
    });
  }

  dismissPaymentSuccess(): void {
    this.paymentSuccess.set(null);
    this.invoiceError.set('');
  }
}