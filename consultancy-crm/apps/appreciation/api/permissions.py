from rest_framework.permissions import BasePermission

from apps.accounts.models import User


class IsActiveAppreciationEmployee(BasePermission):
    """Allow active, non-superuser EMPLOYEE accounts only."""

    message = "Peer appreciation requires an active employee account."

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.is_active
            and user.role == User.Role.EMPLOYEE
            and not user.is_superuser
        )


class IsActiveAppreciationAdmin(BasePermission):
    """Allow active administrators (ADMIN role or Django superuser) only."""

    message = "An active administrator account is required."

    def has_permission(self, request, view):
        user = request.user
        return bool(
            user
            and user.is_authenticated
            and user.is_active
            and user.is_admin
        )
