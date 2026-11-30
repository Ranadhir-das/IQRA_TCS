from django.contrib import admin

from .models import PeerAppreciation


@admin.register(PeerAppreciation)
class PeerAppreciationAdmin(admin.ModelAdmin):
    list_display = (
        "id",
        "month",
        "reviewer_username_snapshot",
        "employee_username_snapshot",
        "score",
        "created_at",
    )
    list_filter = ("month",)
    search_fields = (
        "reviewer_username_snapshot",
        "reviewer_name_snapshot",
        "employee_username_snapshot",
        "employee_name_snapshot",
    )
    readonly_fields = (
        "reviewer",
        "employee",
        "reviewer_username_snapshot",
        "reviewer_name_snapshot",
        "employee_username_snapshot",
        "employee_name_snapshot",
        "month",
        "score",
        "client_event_id",
        "created_at",
    )

    def has_add_permission(self, request):
        return False

    def has_change_permission(self, request, obj=None):
        return False

    def has_delete_permission(self, request, obj=None):
        return False
