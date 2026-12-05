"""
IQRA TCS Calling CRM — User Model

Roles: ADMIN, MANAGER, and EMPLOYEE.
"""

from django.contrib.auth.models import AbstractUser
from django.core.exceptions import ValidationError
from django.db import models


class User(AbstractUser):
    """
    Custom User for IQRA TCS Calling CRM.

    Three business roles:
      - ADMIN:    Organisation-wide access. Manages employees, managers, leads,
                  admissions, recognition, releases, and reports.
      - MANAGER:  Limited Web CRM oversight strictly scoped to their assigned
                  calling employees (cannot reset passwords or grant stars/points).
      - EMPLOYEE: Calling team member using the mobile app; sees only their own
                  assigned leads, calls, follow-ups, admissions, and rewards.

    Django superuser (is_superuser=True) is treated as ADMIN for all business-logic
    checks but should only be used for emergency access — not day-to-day operations.
    """

    class Role(models.TextChoices):
        ADMIN = "ADMIN", "Admin"
        MANAGER = "MANAGER", "Manager"
        EMPLOYEE = "EMPLOYEE", "Employee"

    CALLER_ROLES = (Role.EMPLOYEE, Role.MANAGER)

    role = models.CharField(
        max_length=20,
        choices=Role.choices,
        default=Role.EMPLOYEE,
        db_index=True,
    )

    manager = models.ForeignKey(
        "self",
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="managed_callers",
        limit_choices_to={"role": Role.MANAGER, "is_superuser": False},
        help_text="Optional manager supervising this calling employee.",
    )

    phone = models.CharField(
        max_length=20,
        blank=True,
        help_text="Employee contact number (optional).",
    )

    designation = models.CharField(
        max_length=100,
        blank=True,
        help_text="Job title or designation (optional).",
    )

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    # ── Validation ──────────────────────────────────────────────────────────

    def clean(self):
        super().clean()
        if self.manager_id is not None:
            if self.role != self.Role.EMPLOYEE or self.is_superuser:
                raise ValidationError(
                    {
                        "manager": (
                            "Only calling employees (EMPLOYEE role) can be "
                            "assigned to a manager."
                        )
                    }
                )
            if self.pk is not None and self.manager_id == self.pk:
                raise ValidationError(
                    {"manager": "A user cannot be their own manager."}
                )
            if self.manager is not None and not self.manager.is_manager:
                raise ValidationError(
                    {
                        "manager": (
                            "Selected manager must be a non-superuser account "
                            "with the MANAGER role."
                        )
                    }
                )

    # ── Convenience properties ──────────────────────────────────────────────

    @property
    def is_admin(self) -> bool:
        """True for ADMIN role users and Django superusers."""
        return self.role == self.Role.ADMIN or self.is_superuser

    @property
    def is_manager(self) -> bool:
        """True only for non-superuser MANAGER role users."""
        return self.role == self.Role.MANAGER and not self.is_superuser

    @property
    def is_employee(self) -> bool:
        """True only for non-superuser EMPLOYEE role users."""
        return self.role == self.Role.EMPLOYEE and not self.is_superuser

    @property
    def is_caller(self) -> bool:
        """True for non-superuser accounts permitted to make calls via the mobile app (EMPLOYEE or MANAGER)."""
        return self.role in self.CALLER_ROLES and not self.is_superuser

    @property
    def can_access_webcrm(self) -> bool:
        """True for ADMIN, superuser, and MANAGER accounts."""
        return self.is_admin or self.is_manager

    def __str__(self) -> str:
        name = self.get_full_name()
        label = name if name else self.username
        return f"{label} ({self.get_role_display()})"

    class Meta:
        verbose_name = "User"
        verbose_name_plural = "Users"
        ordering = ["username"]
