from rest_framework.permissions import BasePermission

from apps.accounts.models import User


class IsCallSubmitter(BasePermission):
    """Allow active, non-superuser caller accounts (EMPLOYEE or MANAGER) to submit calls."""

    message = "Call submission requires an active caller account."

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.is_active
            and user.is_caller
        )


class IsActiveCallHistoryUser(BasePermission):
    """Allow active callers (EMPLOYEE or MANAGER) and administrators to view call history."""

    message = "An active caller or administrator account is required."

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.is_active
            and (user.is_admin or user.is_caller)
        )


class IsActiveCallAdmin(BasePermission):
    """Allow active administrators, including Django superusers."""

    message = "An active administrator account is required."

    def has_permission(self, request, view):
        user = request.user
        return bool(user and user.is_authenticated and user.is_active and user.is_admin)
