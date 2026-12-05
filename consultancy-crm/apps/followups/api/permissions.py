from rest_framework.permissions import BasePermission

from apps.accounts.models import User


class IsActiveFollowUpEmployee(BasePermission):
    """Allow active, non-superuser caller accounts (EMPLOYEE or MANAGER) to manage follow-ups."""

    message = "Follow-up actions require an active caller account."

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.is_active
            and user.is_caller
        )


class IsActiveFollowUpUser(BasePermission):
    """Allow active callers (EMPLOYEE or MANAGER) and active administrators."""

    message = "An active caller or administrator account is required."

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.is_active
            and (user.is_admin or user.is_caller)
        )


class IsActiveFollowUpAdmin(BasePermission):
    """Allow active administrators, including Django superusers."""

    message = "An active administrator account is required."

    def has_permission(self, request, view):
        user = request.user
        return bool(user and user.is_authenticated and user.is_active and user.is_admin)
