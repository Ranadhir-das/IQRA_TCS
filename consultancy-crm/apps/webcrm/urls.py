"""URL routing for the IQRA TCS Admin Web CRM (/crm/)."""

from django.urls import path

from . import views

app_name = "webcrm"

urlpatterns = [
    # Auth
    path("login/", views.login_view, name="login"),
    path("logout/", views.logout_view, name="logout"),

    # Dashboard
    path("", views.dashboard_view, name="dashboard"),

    # Leads
    path("leads/", views.lead_list_view, name="lead-list"),
    path("leads/create/", views.lead_create_view, name="lead-create"),
    path("leads/bulk-assign/", views.lead_bulk_assign_view, name="lead-bulk-assign"),
    path("leads/import/", views.lead_import_view, name="lead-import"),
    path("leads/import/template/", views.lead_import_template_view, name="lead-import-template"),
    path("leads/import/preview/", views.lead_import_preview_view, name="lead-import-preview"),
    path("leads/import/commit/", views.lead_import_commit_view, name="lead-import-commit"),
    path("leads/import/<int:pk>/cancel/", views.lead_import_cancel_view, name="lead-import-cancel"),
    path("leads/batches/", views.lead_batch_list_view, name="lead-batch-list"),
    path("leads/batches/<int:pk>/", views.lead_batch_detail_view, name="lead-batch-detail"),
    path("leads/batches/<int:pk>/assign/", views.lead_batch_assign_view, name="lead-batch-assign"),
    path("leads/<int:pk>/", views.lead_detail_view, name="lead-detail"),
    path("leads/<int:pk>/edit/", views.lead_edit_view, name="lead-edit"),
    path("leads/<int:pk>/assign/", views.lead_assign_view, name="lead-assign"),
    path("leads/<int:pk>/archive/", views.lead_archive_toggle_view, name="lead-archive-toggle"),

    # Employees
    path("employees/", views.employee_list_view, name="employee-list"),
    path("employees/create/", views.employee_create_view, name="employee-create"),
    path("employees/<int:pk>/", views.employee_detail_view, name="employee-detail"),
    path("employees/<int:pk>/edit/", views.employee_edit_view, name="employee-edit"),
    path("employees/<int:pk>/toggle-active/", views.employee_toggle_active_view, name="employee-toggle-active"),
    path("employees/<int:pk>/reset-password/", views.employee_reset_password_view, name="employee-reset-password"),

    # Managers (Admin-only)
    path("managers/", views.manager_list_view, name="manager-list"),
    path("managers/create/", views.manager_create_view, name="manager-create"),
    path("managers/<int:pk>/", views.manager_detail_view, name="manager-detail"),
    path("managers/<int:pk>/edit/", views.manager_edit_view, name="manager-edit"),
    path("managers/<int:pk>/assign-callers/", views.manager_assign_callers_view, name="manager-assign-callers"),
    path("managers/<int:pk>/toggle-active/", views.manager_toggle_active_view, name="manager-toggle-active"),
    path("managers/<int:pk>/reset-password/", views.manager_reset_password_view, name="manager-reset-password"),

    # Calls & Outcomes
    path("calls/", views.call_list_view, name="call-list"),
    path("calls/<int:pk>/", views.call_detail_view, name="call-detail"),
    path("calls/<int:pk>/delete/", views.call_delete_view, name="call-delete"),
    path("calls/<int:pk>/recording/", views.call_recording_stream_view, name="call-recording-stream"),
    path("calls/<int:pk>/recording/delete/", views.call_recording_delete_view, name="call-recording-delete"),
    path("recordings/", views.recording_list_view, name="recording-list"),
    path("call-outcomes/", views.call_outcome_list_view, name="call-outcome-list"),
    path("call-outcomes/<int:pk>/update/", views.call_outcome_update_view, name="call-outcome-update"),

    # Follow-ups
    path("follow-ups/", views.followup_list_view, name="followup-list"),
    path("follow-ups/<int:pk>/", views.followup_detail_view, name="followup-detail"),
    path("follow-ups/<int:pk>/cancel/", views.followup_cancel_view, name="followup-cancel"),

    # Reports & Exports
    path("reports/", views.reports_hub_view, name="reports-hub"),
    path("reports/export/", views.reports_export_view, name="reports-export"),

    # Monthly Peer Appreciation Audit
    path("peer-appreciation/", views.peer_appreciation_list_view, name="peer-appreciation-list"),

    # Mobile Caller App Releases & In-App Updates
    path("app-releases/", views.app_release_list_view, name="app-release-list"),
    path("app-releases/upload/", views.app_release_upload_view, name="app-release-upload"),
    path("app-releases/<int:pk>/publish/", views.app_release_publish_toggle_view, name="app-release-publish-toggle"),
    path("app-releases/<int:pk>/mandatory/", views.app_release_mandatory_toggle_view, name="app-release-mandatory-toggle"),

    # Admissions & Caller Incentives
    path("admissions/", views.admission_list_view, name="admission-list"),
    path("admissions/create/", views.admission_create_view, name="admission-create"),
    path("admissions/export/", views.admission_export_view, name="admission-export"),
    path("admissions/<int:pk>/", views.admission_detail_view, name="admission-detail"),
    path("admissions/<int:pk>/edit/", views.admission_edit_view, name="admission-edit"),
    path("admissions/<int:pk>/mark-paid/", views.admission_mark_paid_view, name="admission-mark-paid"),
    path("admissions/<int:pk>/cancel/", views.admission_cancel_view, name="admission-cancel"),

    # Employee Stars & Points Recognition
    path("stars-points/", views.recognition_list_view, name="recognition-list"),
    path("stars-points/award/", views.recognition_award_view, name="recognition-award"),
    path("stars-points/export/", views.recognition_export_view, name="recognition-export"),
    path("stars-points/<int:pk>/revoke/", views.recognition_revoke_view, name="recognition-revoke"),

    # Partner Institutes, Courses & Fee Structures
    path("institutes/", views.institute_list_view, name="institute-list"),
    path("institutes/create/", views.institute_create_view, name="institute-create"),
    path("institutes/import/", views.institute_fee_import_view, name="institute-fee-import"),
    path(
        "institutes/import/template/",
        views.institute_fee_import_template_view,
        name="institute-fee-import-template",
    ),
    path("institutes/<int:pk>/", views.institute_detail_view, name="institute-detail"),
    path("institutes/<int:pk>/edit/", views.institute_edit_view, name="institute-edit"),
    path(
        "institutes/<int:pk>/toggle-active/",
        views.institute_toggle_active_view,
        name="institute-toggle-active",
    ),
    path("institutes/<int:pk>/delete/", views.institute_delete_view, name="institute-delete"),
    path(
        "institutes/<int:pk>/courses/add/",
        views.institute_course_create_view,
        name="institute-course-create",
    ),
    path(
        "institutes/courses/<int:pk>/edit/",
        views.institute_course_edit_view,
        name="institute-course-edit",
    ),
    path(
        "institutes/courses/<int:pk>/toggle-active/",
        views.institute_course_toggle_active_view,
        name="institute-course-toggle-active",
    ),
    path(
        "institutes/courses/<int:pk>/delete/",
        views.institute_course_delete_view,
        name="institute-course-delete",
    ),
]
