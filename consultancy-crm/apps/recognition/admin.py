from django.contrib import admin

from .models import EmployeeReward


@admin.register(EmployeeReward)
class EmployeeRewardAdmin(admin.ModelAdmin):
    list_display = (
        "id",
        "employee_username_snapshot",
        "stars",
        "points",
        "award_type",
        "category",
        "is_revoked",
        "awarded_by_username_snapshot",
        "created_at",
    )
    list_filter = ("award_type", "category", "is_revoked", "created_at")
    search_fields = (
        "employee_username_snapshot",
        "employee_name_snapshot",
        "title",
        "reason",
        "awarded_by_username_snapshot",
    )
    readonly_fields = (
        "employee_username_snapshot",
        "employee_name_snapshot",
        "awarded_by_username_snapshot",
        "awarded_by_name_snapshot",
        "revoked_by_username_snapshot",
        "created_at",
    )

    def has_delete_permission(self, request, obj=None):
        return False
