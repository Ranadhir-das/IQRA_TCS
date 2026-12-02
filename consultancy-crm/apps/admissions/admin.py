from django.contrib import admin

from .models import Admission, AdmissionEvent


@admin.register(Admission)
class AdmissionAdmin(admin.ModelAdmin):
    list_display = (
        "id",
        "student_name",
        "course_name",
        "caller_username_snapshot",
        "caller_amount",
        "status",
        "payout_status",
        "admission_date",
    )
    list_filter = ("status", "payout_status", "source_type", "admission_date")
    search_fields = (
        "student_name",
        "student_phone",
        "course_name",
        "institute_name",
        "caller_username_snapshot",
        "caller_name_snapshot",
    )
    readonly_fields = (
        "caller_username_snapshot",
        "caller_name_snapshot",
        "created_by_username_snapshot",
        "created_by_name_snapshot",
        "paid_by_username_snapshot",
        "cancelled_by_username_snapshot",
        "created_at",
        "updated_at",
    )

    def has_delete_permission(self, request, obj=None):
        return False


@admin.register(AdmissionEvent)
class AdmissionEventAdmin(admin.ModelAdmin):
    list_display = (
        "id",
        "admission",
        "event_type",
        "actor_username_snapshot",
        "caller_amount_snapshot",
        "payout_status_snapshot",
        "created_at",
    )
    list_filter = ("event_type", "payout_status_snapshot")
    readonly_fields = (
        "admission",
        "event_type",
        "actor",
        "actor_username_snapshot",
        "actor_name_snapshot",
        "caller_amount_snapshot",
        "payout_status_snapshot",
        "note",
        "created_at",
    )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
