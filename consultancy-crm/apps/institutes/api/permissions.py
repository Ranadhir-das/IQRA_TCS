from rest_framework.permissions import BasePermission


class IsActiveInstituteViewer(BasePermission):
    """Allow active callers (EMPLOYEE / MANAGER) and administrators to browse institutes and fee structures."""

    message = "An active caller or administrator account is required."

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.is_active
            and (user.is_admin or user.is_caller)
        )


class IsActiveInstituteAdmin(BasePermission):
    """Allow only active administrators to manage institutes, courses, and fee structures."""

    message = "An active administrator account is required."

    def has_permission(self, request, view):
        user = request.user
        return bool(user and user.is_authenticated and user.is_active and user.is_admin)
