/**
 * IQRA TCS Employee Caller App — Domain & API Contract Types
 * Aligned with `/Users/apple/Projects/iqra-tcs/consultancy-crm` (`/api/v1/`).
 */

export type UserRole = 'ADMIN' | 'MANAGER' | 'EMPLOYEE';

/**
 * Subset of user fields returned inside `POST /api/v1/auth/login/` response.
 */
export interface LoginUserSummary {
  id: number;
  username: string;
  email: string;
  full_name: string;
  role: UserRole;
  is_active: boolean;
}

/**
 * Full employee profile returned by `GET /api/v1/auth/me/` (`UserProfileSerializer`).
 */
export interface UserProfile {
  id: number;
  username: string;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  role: UserRole;
  phone: string;
  designation: string;
  is_active: boolean;
  date_joined: string;
  last_login: string | null;
}

/**
 * Request body for `POST /api/v1/auth/login/` (`LoginSerializer`).
 */
export interface LoginRequest {
  username: string;
  password: string;
}

/**
 * Response body from `POST /api/v1/auth/login/` (`LoginView`).
 */
export interface LoginResponse {
  access: string;
  refresh: string;
  user: LoginUserSummary;
}

/**
 * Response body from `POST /api/v1/auth/refresh/` (`CustomTokenRefreshView`).
 * Note: Backend sets `ROTATE_REFRESH_TOKENS=True` and `BLACKLIST_AFTER_ROTATION=True`,
 * so `refresh` is rotated on every refresh call.
 */
export interface TokenRefreshResponse {
  access: string;
  refresh?: string;
}

/**
 * Request body for `POST /api/v1/auth/change-password/` (`SelfChangePasswordSerializer`).
 */
export interface ChangePasswordRequest {
  current_password: string;
  new_password: string;
  confirm_password: string;
}

export interface ApiMessageResponse {
  detail: string;
}

/**
 * Lead status choices defined in `apps/leads/models.py` (`Lead.Status`).
 */
export type LeadStatus =
  | 'NEW'
  | 'CONTACTED'
  | 'INTERESTED'
  | 'NOT_INTERESTED'
  | 'CONVERTED';

export type LeadStatusFilter = 'ALL' | LeadStatus;

export type LeadSource = 'CRM' | 'EXTERNAL';

export type LeadSourceFilter = 'ALL' | LeadSource;

/**
 * Employee-facing lead representation returned by `GET /api/v1/leads/`,
 * `GET /api/v1/leads/<id>/`, and `POST /api/v1/leads/external/` (`EmployeeLeadSerializer`).
 * Excludes admin-only `internal_notes` and assignment metadata.
 */
export interface EmployeeLead {
  id: number;
  name: string;
  phone: string;
  alternate_phone: string;
  email: string;
  father_name?: string;
  mother_name?: string;
  gender?: string;
  school?: string;
  stream_12th?: string;
  subjects_12th?: string;
  course_interest: string;
  address?: string;
  enquiry_details: string;
  status: LeadStatus;
  source: LeadSource;
  is_external: boolean;
  import_batch_id?: number | null;
  import_batch_name?: string | null;
  import_batch_created_at?: string | null;
  assigned_at?: string | null;
  call_count?: number;
  last_called_at?: string | null;
  is_pending_call?: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * Request body for `POST /api/v1/leads/external/` (`CallerExternalLeadCreateSerializer`).
 */
export interface CallerExternalLeadCreateRequest {
  name: string;
  phone: string;
  alternate_phone?: string;
  email?: string;
  father_name?: string;
  mother_name?: string;
  gender?: string;
  school?: string;
  stream_12th?: string;
  subjects_12th?: string;
  course_interest?: string;
  address?: string;
  enquiry_details?: string;
}

/**
 * Standard DRF `PageNumberPagination` response envelope.
 */
export interface PaginatedResponse<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

/**
 * Supported query parameters on `GET /api/v1/leads/` for `EMPLOYEE` users.
 */
export interface AssignedLeadsQueryParams {
  page?: number;
  page_size?: number;
  search?: string;
  status?: LeadStatus;
  source?: LeadSource;
}

// ─── Phase 2: Call Outcomes, Call Submissions & Call History ────────────────

/**
 * Administrator-configured call outcome returned by `GET /api/v1/call-outcomes/`
 * (`CallOutcomeSerializer`).
 */
export interface CallOutcome {
  id: number;
  code: string;
  label: string;
  is_active: boolean;
  display_order: number;
}

export type InterestedStream = 'ARTS' | 'SCIENCE' | 'COMMERCE';

export type InterestedSubStream = 'BIOSCIENCE' | 'PURE_SCIENCE';

export interface InterestedInstituteSnapshot {
  id: number;
  name: string;
  location?: string;
}

export interface InterestedCourseSnapshot {
  id: number;
  institute_id: number;
  institute_name: string;
  name: string;
  total_fee?: string | null;
}

export interface InstituteCourseItem {
  id: number;
  institute_id: number;
  institute_name: string;
  name: string;
  stream: string;
  duration: string;
  total_fee: string | null;
  effective_total_fee: string | null;
  tuition_fee: string | null;
  admission_fee: string | null;
  hostel_fee: string | null;
  other_fee: string | null;
  fee_structure_details: string;
  eligibility: string;
  is_active: boolean;
  display_order: number;
}

export interface InstituteItem {
  id: number;
  name: string;
  code: string;
  location: string;
  description: string;
  is_active: boolean;
  display_order: number;
  courses_count: number;
  courses: InstituteCourseItem[];
}

/**
 * Request body for `POST /api/v1/calls/` (`CallSubmissionSerializer`).
 * Optional interested qualification fields are included only when populated.
 * `duration_seconds` is computed server-side from `started_at` and `ended_at`.
 */
export interface CallSubmissionRequest {
  lead_id: number;
  client_event_id: string;
  outcome_code: string;
  started_at: string;
  ended_at: string;
  employee_notes?: string;
  interested_stream?: InterestedStream | '';
  interested_sub_stream?: InterestedSubStream | '';
  interested_institute_ids?: number[];
  interested_course_ids?: number[];
}

/**
 * Response body from `POST /api/v1/calls/` (`CallSubmissionResponseSerializer`).
 * Returned with HTTP 201 on new creation or HTTP 200 on exact idempotent retry.
 */
export interface CallSubmissionResponse {
  id: number;
  lead_id: number;
  client_event_id: string;
  outcome_code_snapshot: string;
  outcome_label_snapshot: string;
  started_at: string;
  ended_at: string;
  duration_seconds: number;
  employee_notes: string;
  interested_stream?: InterestedStream | '';
  interested_sub_stream?: InterestedSubStream | '';
  interested_institutes?: InterestedInstituteSnapshot[];
  interested_courses?: InterestedCourseSnapshot[];
  has_recording?: boolean;
  recording_duration_seconds?: number | null;
  created_at: string;
}

/**
 * Employee call history item returned by `GET /api/v1/calls/` and `GET /api/v1/calls/<id>/`
 * (`CallHistorySerializer`).
 */
export interface CallHistoryItem {
  id: number;
  lead_id: number;
  lead_name: string;
  caller_username_snapshot: string;
  caller_name_snapshot: string;
  outcome_code_snapshot: string;
  outcome_label_snapshot: string;
  started_at: string;
  ended_at: string;
  duration_seconds: number;
  employee_notes: string;
  interested_stream?: InterestedStream | '';
  interested_sub_stream?: InterestedSubStream | '';
  interested_institutes?: InterestedInstituteSnapshot[];
  interested_courses?: InterestedCourseSnapshot[];
  has_recording?: boolean;
  recording_duration_seconds?: number | null;
  created_at: string;
}

/**
 * Supported query parameters on `GET /api/v1/calls/` for `EMPLOYEE` users
 * (`CallHistoryFilterSerializer`).
 */
export interface CallHistoryQueryParams {
  lead_id?: number;
  outcome_code?: string;
  started_at_from?: string;
  started_at_to?: string;
  page?: number;
  page_size?: number;
}

// ─── Phase 2: Follow-Ups & Lifecycle Operations ─────────────────────────────

export type FollowUpStatus = 'PENDING' | 'COMPLETED' | 'CANCELLED';

export type FollowUpDueState = 'today' | 'overdue' | 'upcoming';

/**
 * Employee follow-up representation returned by `GET /api/v1/follow-ups/`,
 * `POST /api/v1/follow-ups/`, and lifecycle endpoints (`EmployeeFollowUpSerializer`).
 * `lead_phone` is optionally enriched client-side from the employee's assigned lead cache.
 */
export interface EmployeeFollowUp {
  id: number;
  lead_id: number;
  lead_name: string;
  lead_phone?: string;
  call_id: number | null;
  scheduled_at: string;
  status: FollowUpStatus;
  notes: string;
  completed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Request body for `POST /api/v1/follow-ups/` (`FollowUpCreateSerializer`).
 * Requires `Idempotency-Key: <UUID>` request header.
 */
export interface FollowUpCreateRequest {
  lead_id: number;
  call_id?: number | null;
  scheduled_at: string;
  notes?: string;
}

/**
 * Request body for `POST /api/v1/follow-ups/<id>/reschedule/` (`FollowUpRescheduleSerializer`).
 * Requires `Idempotency-Key: <UUID>` request header.
 */
export interface FollowUpRescheduleRequest {
  scheduled_at: string;
  notes?: string;
  reason?: string;
}

/**
 * Request body for `POST /api/v1/follow-ups/<id>/cancel/` (`FollowUpCancelSerializer`).
 */
export interface FollowUpCancelRequest {
  reason?: string;
}

/**
 * Supported query parameters on `GET /api/v1/follow-ups/` for `EMPLOYEE` users
 * (`FollowUpFilterSerializer`).
 */
export interface FollowUpListQueryParams {
  status?: FollowUpStatus;
  lead_id?: number;
  scheduled_from?: string;
  scheduled_to?: string;
  due_state?: FollowUpDueState;
  page?: number;
  page_size?: number;
}

// ─── Phase 3: Semi-Automatic Auto Dialer & Monthly Peer Appreciation ────────

export type AutoDialerSessionStatus = 'idle' | 'active' | 'paused' | 'stopped';

export type CallAttemptLifecycleState =
  | 'PREPARED'
  | 'COUNTDOWN'
  | 'CALL_INITIATED'
  | 'RINGING'
  | 'OFFHOOK'
  | 'CALL_ENDED'
  | 'OUTCOME_PENDING'
  | 'SUBMITTED'
  | 'FAILED'
  | 'CANCELLED';

export type CallDurationDetectionSource =
  | 'DETECTED_CALL_STATE'
  | 'MANUAL_FALLBACK'
  | 'MANUAL_CORRECTION'
  | 'AMBIGUOUS_FALLBACK';

export type CallLaunchActionMode = 'ACTION_CALL' | 'ACTION_DIAL_FALLBACK';

export type PermissionGrantState = 'granted' | 'denied' | 'never_ask_again';

export interface AutoDialerPermissionSnapshot {
  callPhone: PermissionGrantState;
  readPhoneState: PermissionGrantState;
  canDirectCall: boolean;
  canDetectCallState: boolean;
}

export interface AutoDialerSkippedLead {
  leadId: number;
  reason: string;
  skippedAtIso: string;
}

export interface AutoDialerAttemptDraft {
  clientEventId: string;
  leadId: number;
  leadName: string;
  normalizedPhone: string;
  dialerOpenedAtIso: string;
  returnedToAppAtIso: string | null;
  suggestedDurationSeconds: number | null;
  /** State machine lifecycle phase for the current outgoing attempt. */
  attemptState?: CallAttemptLifecycleState;
  /** Whether the call was launched via native ACTION_CALL or explicit ACTION_DIAL fallback. */
  callActionMode?: CallLaunchActionMode;
  /** Monotonic clock reading (ms) when native calling was initiated. */
  callInitiatedMonotonicMs?: number | null;
  /** Wall-clock ISO timestamp when native CALL_STATE_OFFHOOK was first observed. */
  offhookStartedAtIso?: string | null;
  /** Monotonic clock reading (ms) when native CALL_STATE_OFFHOOK was first observed. */
  offhookMonotonicMs?: number | null;
  /** Wall-clock ISO timestamp when native CALL_STATE_IDLE was observed after OFFHOOK. */
  idleEndedAtIso?: string | null;
  /** Monotonic clock reading (ms) when native CALL_STATE_IDLE was observed after OFFHOOK. */
  idleMonotonicMs?: number | null;
  /** Automatically detected duration in whole seconds from OFFHOOK -> IDLE. Null when not detected. */
  detectedDurationSeconds?: number | null;
  /** Provenance of the call duration (detected via call-state vs manual fallback/correction). */
  durationSource?: CallDurationDetectionSource;
  /** Human-readable explanation when automatic call duration detection was unavailable or ambiguous. */
  detectionFailureReason?: string | null;
  /** True if an incoming call (CALL_STATE_RINGING) interrupted or overlapped the outgoing attempt. */
  interruptedByIncomingCall?: boolean;
  selectedOutcomeCode?: string;
  interestedStream?: InterestedStream | '';
  interestedSubStream?: InterestedSubStream | '';
  interestedInstituteIds?: number[];
  interestedCourseIds?: number[];
  confirmedDurationSeconds?: number;
  employeeNotes?: string;
  frozenStartedAtIso?: string;
  frozenEndedAtIso?: string;
  lastError?: string | null;
}

export interface AutoDialerSessionState {
  sessionId: string;
  userId: number;
  status: AutoDialerSessionStatus;
  startedAtIso: string;
  updatedAtIso: string;
  eligibleStatuses: LeadStatus[];
  includeCalledLeads?: boolean;
  queueLeadIds: number[];
  currentLeadId: number | null;
  completedLeadIds: number[];
  skippedLeads: AutoDialerSkippedLead[];
  activeAttemptDraft: AutoDialerAttemptDraft | null;
}

export interface AutoDialerProgressSummary {
  totalQueued: number;
  completedCount: number;
  skippedCount: number;
  remainingCount: number;
}

export interface PeerColleagueSummary {
  id: number;
  username: string;
  full_name: string;
  designation: string;
}

export interface GivenPeerReviewSummary {
  id: number;
  employee_id: number;
  employee_username: string;
  employee_full_name: string;
  month: string;
  score: number;
  created_at: string;
}

export interface ReceivedPeerAppreciationAggregate {
  month: string;
  average_score: number | null;
  review_count: number;
}

export interface PeerAppreciationStatusResponse {
  month: string;
  month_label: string;
  is_eligible: boolean;
  is_completed: boolean;
  has_pending: boolean;
  total_eligible_peers: number;
  completed_count: number;
  remaining_count: number;
  pending_peers: PeerColleagueSummary[];
  given_reviews: GivenPeerReviewSummary[];
  received_appreciation: ReceivedPeerAppreciationAggregate;
}

export interface PeerAppreciationSubmitRequest {
  employee_id: number;
  score: number;
  client_event_id?: string;
}

export interface PeerAppreciationSubmitResponse {
  id: number;
  employee_id: number;
  employee_username: string;
  employee_full_name: string;
  month: string;
  score: number;
  client_event_id: string | null;
  created_at: string;
}

export interface EmployeeWorkspaceSummaryResponse {
  timezone: string;
  server_date: string;
  greeting: string;
  leads: {
    total_assigned: number;
    new_count: number;
    contacted_count: number;
    interested_count: number;
    not_interested_count: number;
    converted_count: number;
    pipeline_percentages: {
      new_pct: number;
      contacted_pct: number;
      interested_pct: number;
    };
  };
  follow_ups: {
    pending_count: number;
    overdue_count: number;
    today_count: number;
    upcoming_count: number;
    completed_count: number;
    cancelled_count: number;
  };
  calls: {
    outcome_code: string | null;
    total_calls: number;
    today_calls_count: number;
    total_talk_time_seconds: number;
    average_duration_seconds: number;
  };
  recent_leads: EmployeeLead[];
}

// ─── Phase 6: Admissions & Caller Incentives ────────────────────────────────

export type AdmissionSourceType = 'LEAD' | 'EXTERNAL';

export type AdmissionStatus = 'CONFIRMED' | 'CANCELLED';

export type AdmissionPayoutStatus = 'PENDING' | 'PAID' | 'CANCELLED';

/**
 * Caller-facing admission representation returned by `GET /api/v1/admissions/`
 * (`EmployeeAdmissionSerializer`). Never includes admin-only internal notes.
 */
export interface EmployeeAdmission {
  id: number;
  source_type: AdmissionSourceType;
  source_type_display: string;
  lead_id: number | null;
  student_name: string;
  student_phone: string;
  student_email: string;
  course_name: string;
  institute_name: string;
  admission_date: string;
  student_fee: string | null;
  caller_amount: string;
  status: AdmissionStatus;
  status_display: string;
  payout_status: AdmissionPayoutStatus;
  payout_status_display: string;
  paid_at: string | null;
  payout_reference: string;
  notes: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
}

/**
 * Server-computed admissions & caller INR payout summary returned by
 * `GET /api/v1/admissions/summary/`.
 */
export interface EmployeeAdmissionsSummary {
  timezone: string;
  server_date: string;
  currency: string;
  total_admissions: number;
  cancelled_admissions: number;
  lead_admissions: number;
  external_admissions: number;
  paid_count: number;
  pending_count: number;
  this_month_admissions: number;
  today_admissions: number;
  total_caller_amount: string;
  paid_caller_amount: string;
  pending_caller_amount: string;
  this_month_caller_amount: string;
  today_caller_amount: string;
}

export interface AdmissionListQueryParams {
  status?: AdmissionStatus;
  payout_status?: AdmissionPayoutStatus;
  source_type?: AdmissionSourceType;
  search?: string;
  page?: number;
  page_size?: number;
}

// ─── Phase 7: Employee Stars & Points Recognition ───────────────────────────

export type RecognitionAwardType = 'STARS' | 'POINTS' | 'BOTH';

export type RecognitionCategory =
  | 'PERFORMANCE'
  | 'ADMISSION_BONUS'
  | 'PUNCTUALITY'
  | 'TEAMWORK'
  | 'SPECIAL'
  | 'ADJUSTMENT';

/**
 * Caller-facing star/point recognition award returned by `GET /api/v1/recognition/`
 * (`EmployeeOwnRewardSerializer`). Never includes admin-only internal notes.
 */
export interface EmployeeRewardItem {
  id: number;
  award_type: RecognitionAwardType;
  award_type_display: string;
  category: RecognitionCategory;
  category_display: string;
  stars: number;
  points: number;
  title: string;
  reason: string;
  awarded_by_name: string;
  created_at: string;
}

/**
 * Server-computed employee stars & points summary shown on the Employee Profile
 * (`GET /api/v1/recognition/summary/`).
 */
export interface EmployeeRecognitionSummary {
  timezone: string;
  total_stars: number;
  total_points: number;
  this_month_stars: number;
  this_month_points: number;
  awards_count: number;
  badge_tier: string;
  recent_awards: EmployeeRewardItem[];
}

export interface RecognitionListQueryParams {
  award_type?: RecognitionAwardType;
  category?: RecognitionCategory;
  search?: string;
  page?: number;
  page_size?: number;
}

// ─── Phase 8: Outgoing Call Recording Sync & Post-Sync Device Cleanup ───────

export type RecordingSourceType = 'OEM_AUTO_SYNC' | 'MANUAL_ATTACH';

export interface CallRecordingUploadResponse {
  call_id: number;
  has_recording: boolean;
  original_filename: string;
  original_format: string;
  content_type: string;
  source_type: RecordingSourceType;
  duration_seconds: number | null;
  uploaded_file_size: number;
  file_size: number;
  source_sha256: string;
  sha256: string;
  transcoded: boolean;
  created_at: string;
}

export type RecordingSyncJobStatus =
  | 'pending'
  | 'uploading'
  | 'uploaded'
  | 'failed'
  | 'unmatched';

export type DeviceCleanupState =
  | 'pending'
  | 'deleted'
  | 'requires_confirmation'
  | 'skipped';

export interface RecordingSyncJob {
  callId: number;
  leadId: number;
  leadName: string;
  leadPhone: string;
  startedAtIso: string;
  endedAtIso: string;
  durationSeconds: number;
  status: RecordingSyncJobStatus;
  attempts: number;
  matchedFileName?: string | null;
  matchedSourceUri?: string | null;
  matchedSourceKind?: 'mediastore' | 'saf' | 'manual' | null;
  matchedFileSize?: number | null;
  deviceCleanupState: DeviceCleanupState;
  lastError?: string | null;
  createdAtIso: string;
  updatedAtIso: string;
  uploadedAtIso?: string | null;
}

export interface RecordingSyncConfig {
  autoSyncEnabled: boolean;
  deleteAfterSync: boolean;
  folderUri: string | null;
  folderName: string | null;
  folderWritable: boolean;
}

// ─── Caller Performance Analytics ───────────────────────────────────────────

export type PerformancePreset = 'today' | 'yesterday' | 'last_7_days' | 'custom';

export interface PerformanceQueryParams {
  preset: PerformancePreset;
  date_from?: string;
  date_to?: string;
}

export interface CallerPerformanceOutcomeItem {
  outcome_code: string;
  outcome_label: string;
  count: number;
  total_duration_seconds: number;
  percentage: number;
}

export interface CallerPerformanceDailyItem {
  date: string;
  total_calls: number;
  connected_calls: number;
  unique_leads_called: number;
  total_duration_seconds: number;
}

export interface CallerPerformanceResponse {
  period: {
    timezone: string;
    server_date: string;
    preset: string;
    date_from: string;
    date_to: string;
    day_count: number;
    start_at: string;
    end_exclusive_at: string;
  };
  calls: {
    total_calls: number;
    unique_leads_called: number;
    connected_calls: number;
    unconnected_calls: number;
    connect_rate_pct: number;
    total_duration_seconds: number;
    average_duration_seconds: number;
    average_connected_duration_seconds: number;
    longest_call_seconds: number;
    interested_calls: number;
    callback_calls: number;
    by_outcome: CallerPerformanceOutcomeItem[];
    daily_breakdown: CallerPerformanceDailyItem[];
  };
  activity: {
    followups_scheduled: number;
    followups_completed: number;
    external_leads_added: number;
    admissions_count: number;
  };
}
