"""Immutable audit ledger for admin-awarded employee stars and points."""

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import models
from django.db.models import Q

REWARD_TYPE_VALUES = ("STARS", "POINTS", "BOTH")
REWARD_CATEGORY_VALUES = (
    "PERFORMANCE",
    "ADMISSION_BONUS",
    "PUNCTUALITY",
    "TEAMWORK",
    "SPECIAL",
    "ADJUSTMENT",
)
MIN_STARS_PER_ENTRY = -100
MAX_STARS_PER_ENTRY = 100
MIN_POINTS_PER_ENTRY = -100000
MAX_POINTS_PER_ENTRY = 100000


class EmployeeRewardQuerySet(models.QuerySet):
    """QuerySet preventing accidental hard deletion of recognition audit records."""

    def delete(self):
        raise ValidationError(
            "Employee star and point awards are permanent audit records and cannot be deleted. "
            "Use revoke instead."
        )


class EmployeeReward(models.Model):
    """Individual star and/or point recognition entry awarded by an administrator to an employee."""

    class AwardType(models.TextChoices):
        STARS = "STARS", "Stars"
        POINTS = "POINTS", "Points"
        BOTH = "BOTH", "Stars & Points"

    class Category(models.TextChoices):
        PERFORMANCE = "PERFORMANCE", "Top Performance"
        ADMISSION_BONUS = "ADMISSION_BONUS", "Admission Excellence"
        PUNCTUALITY = "PUNCTUALITY", "Punctuality & Discipline"
        TEAMWORK = "TEAMWORK", "Teamwork & Support"
        SPECIAL = "SPECIAL", "Special Appreciation"
        ADJUSTMENT = "ADJUSTMENT", "Manual Adjustment"

    objects = EmployeeRewardQuerySet.as_manager()

    employee = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="recognition_rewards",
        db_index=False,
    )
    employee_username_snapshot = models.CharField(max_length=150)
    employee_name_snapshot = models.CharField(max_length=302)

    award_type = models.CharField(
        max_length=12,
        choices=AwardType.choices,
        default=AwardType.STARS,
    )
    category = models.CharField(
        max_length=24,
        choices=Category.choices,
        default=Category.PERFORMANCE,
    )
    stars = models.IntegerField(
        default=0,
        validators=[
            MinValueValidator(MIN_STARS_PER_ENTRY),
            MaxValueValidator(MAX_STARS_PER_ENTRY),
        ],
        help_text="Number of stars awarded (or adjusted) in this entry.",
    )
    points = models.IntegerField(
        default=0,
        validators=[
            MinValueValidator(MIN_POINTS_PER_ENTRY),
            MaxValueValidator(MAX_POINTS_PER_ENTRY),
        ],
        help_text="Number of points awarded (or adjusted) in this entry.",
    )
    title = models.CharField(
        max_length=120,
        blank=True,
        help_text="Short recognition badge headline visible on the employee profile.",
    )
    reason = models.TextField(
        blank=True,
        help_text="Appreciation message visible to the employee on their profile.",
    )
    admin_notes = models.TextField(
        blank=True,
        help_text="Internal administrator notes (never exposed to calling employees).",
    )

    awarded_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="given_recognition_rewards",
    )
    awarded_by_username_snapshot = models.CharField(max_length=150)
    awarded_by_name_snapshot = models.CharField(max_length=302)

    is_revoked = models.BooleanField(default=False)
    revoked_at = models.DateTimeField(null=True, blank=True)
    revoked_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.PROTECT,
        related_name="revoked_recognition_rewards",
    )
    revoked_by_username_snapshot = models.CharField(max_length=150, blank=True)
    revocation_reason = models.TextField(blank=True)

    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        verbose_name = "Employee Reward"
        verbose_name_plural = "Employee Rewards"
        ordering = ["-created_at", "-id"]
        indexes = [
            models.Index(
                fields=["employee", "is_revoked", "created_at"],
                name="recog_emp_revoked_time_idx",
            ),
            models.Index(
                fields=["is_revoked", "award_type", "created_at"],
                name="recog_revoked_type_time_idx",
            ),
        ]
        constraints = [
            models.CheckConstraint(
                condition=Q(award_type__in=REWARD_TYPE_VALUES),
                name="recog_award_type_valid",
            ),
            models.CheckConstraint(
                condition=Q(category__in=REWARD_CATEGORY_VALUES),
                name="recog_category_valid",
            ),
            models.CheckConstraint(
                condition=~(Q(stars=0) & Q(points=0)),
                name="recog_non_zero_stars_or_points",
            ),
            models.CheckConstraint(
                condition=Q(stars__gte=MIN_STARS_PER_ENTRY, stars__lte=MAX_STARS_PER_ENTRY),
                name="recog_stars_bounds",
            ),
            models.CheckConstraint(
                condition=Q(points__gte=MIN_POINTS_PER_ENTRY, points__lte=MAX_POINTS_PER_ENTRY),
                name="recog_points_bounds",
            ),
        ]

    @staticmethod
    def derive_award_type(stars: int, points: int) -> str:
        if stars != 0 and points != 0:
            return EmployeeReward.AwardType.BOTH
        if stars != 0:
            return EmployeeReward.AwardType.STARS
        return EmployeeReward.AwardType.POINTS

    def clean(self):
        super().clean()
        if (self.stars or 0) == 0 and (self.points or 0) == 0:
            raise ValidationError(
                "Please award at least 1 star or non-zero points."
            )
        if not (MIN_STARS_PER_ENTRY <= self.stars <= MAX_STARS_PER_ENTRY):
            raise ValidationError(
                {"stars": f"Stars must be between {MIN_STARS_PER_ENTRY} and {MAX_STARS_PER_ENTRY}."}
            )
        if not (MIN_POINTS_PER_ENTRY <= self.points <= MAX_POINTS_PER_ENTRY):
            raise ValidationError(
                {"points": f"Points must be between {MIN_POINTS_PER_ENTRY} and {MAX_POINTS_PER_ENTRY}."}
            )
        self.award_type = self.derive_award_type(self.stars, self.points)

    def save(self, *args, **kwargs):
        if self._state.adding:
            if self.employee_id and not self.employee_username_snapshot:
                self.employee_username_snapshot = self.employee.username
                self.employee_name_snapshot = (
                    (self.employee.get_full_name() or "").strip() or self.employee.username
                )
            if self.awarded_by_id and not self.awarded_by_username_snapshot:
                self.awarded_by_username_snapshot = self.awarded_by.username
                self.awarded_by_name_snapshot = (
                    (self.awarded_by.get_full_name() or "").strip() or self.awarded_by.username
                )
        self.award_type = self.derive_award_type(self.stars, self.points)
        self.full_clean()
        super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValidationError(
            "Employee star and point awards are permanent audit records and cannot be deleted. "
            "Use revoke instead."
        )

    def __str__(self) -> str:
        parts = []
        if self.stars:
            parts.append(f"{self.stars:+d}★")
        if self.points:
            parts.append(f"{self.points:+d} pts")
        return f"Reward #{self.pk} -> @{self.employee_username_snapshot} ({', '.join(parts)})"
