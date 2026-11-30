"""Monthly employee-to-employee peer appreciation data model."""

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import MaxValueValidator, MinValueValidator, RegexValidator
from django.db import models
from django.db.models import F, Q


MONTH_YYYY_MM_REGEX = r"\A\d{4}-(0[1-9]|1[0-2])\Z"

MONTH_FORMAT_VALIDATOR = RegexValidator(
    regex=MONTH_YYYY_MM_REGEX,
    message="Month must be in YYYY-MM format (01 through 12).",
)


class PeerAppreciationQuerySet(models.QuerySet):
    """QuerySet that prevents hard deletion of historical appreciation records."""

    def delete(self):
        raise ValidationError(
            "Peer appreciation records are permanent audit records and cannot be deleted."
        )


class PeerAppreciation(models.Model):
    """Immutable monthly 1–10 collaboration & support rating from one employee to another."""

    objects = PeerAppreciationQuerySet.as_manager()

    reviewer = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="given_peer_appreciations",
        db_index=False,
    )
    employee = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="received_peer_appreciations",
        db_index=False,
    )
    reviewer_username_snapshot = models.CharField(max_length=150, editable=False)
    reviewer_name_snapshot = models.CharField(max_length=302, editable=False)
    employee_username_snapshot = models.CharField(max_length=150, editable=False)
    employee_name_snapshot = models.CharField(max_length=302, editable=False)
    month = models.CharField(
        max_length=7,
        validators=[MONTH_FORMAT_VALIDATOR],
        help_text="Review period in YYYY-MM format (previous completed calendar month in Asia/Kolkata).",
    )
    score = models.PositiveSmallIntegerField(
        validators=[MinValueValidator(1), MaxValueValidator(10)],
        help_text="Collaboration & Support rating from 1 to 10.",
    )
    client_event_id = models.UUIDField(
        null=True,
        blank=True,
        help_text="Optional client-generated UUID for idempotent retry handling.",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    _SNAPSHOT_FIELDS = (
        "reviewer_username_snapshot",
        "reviewer_name_snapshot",
        "employee_username_snapshot",
        "employee_name_snapshot",
    )

    class Meta:
        verbose_name = "Peer Appreciation"
        verbose_name_plural = "Peer Appreciations"
        ordering = ["-month", "-created_at", "-id"]
        constraints = [
            models.UniqueConstraint(
                fields=["reviewer", "employee", "month"],
                name="peer_appreciation_reviewer_employee_month_uniq",
            ),
            models.UniqueConstraint(
                fields=["reviewer", "client_event_id"],
                condition=Q(client_event_id__isnull=False),
                name="peer_appreciation_reviewer_event_uniq",
            ),
            models.CheckConstraint(
                condition=Q(score__gte=1, score__lte=10),
                name="peer_appreciation_score_between_1_and_10",
            ),
            models.CheckConstraint(
                condition=~Q(reviewer=F("employee")),
                name="peer_appreciation_no_self_rating",
            ),
            models.CheckConstraint(
                condition=Q(month__regex=MONTH_YYYY_MM_REGEX),
                name="peer_appreciation_month_yyyy_mm",
            ),
        ]
        indexes = [
            models.Index(fields=["employee", "month"], name="peer_appr_emp_month_idx"),
            models.Index(fields=["reviewer", "month"], name="peer_appr_rev_month_idx"),
        ]

    def clean(self):
        super().clean()
        if self.reviewer_id and self.employee_id and self.reviewer_id == self.employee_id:
            raise ValidationError({"employee": "Employees cannot rate themselves."})
        if self.score is None or not isinstance(self.score, int) or isinstance(self.score, bool):
            raise ValidationError({"score": "Score must be an integer between 1 and 10."})
        if self.score < 1 or self.score > 10:
            raise ValidationError({"score": "Score must be between 1 and 10."})

    def save(self, *args, **kwargs):
        if self._state.adding:
            reviewer = self.reviewer
            employee = self.employee
            self.reviewer_username_snapshot = reviewer.username
            self.reviewer_name_snapshot = (reviewer.get_full_name() or "").strip() or reviewer.username
            self.employee_username_snapshot = employee.username
            self.employee_name_snapshot = (employee.get_full_name() or "").strip() or employee.username
            self.full_clean()
        elif self.pk:
            raise ValidationError(
                "Submitted peer appreciation ratings are immutable and cannot be modified."
            )
        super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValidationError(
            "Peer appreciation records are permanent audit records and cannot be deleted."
        )

    def __str__(self) -> str:
        return (
            f"{self.reviewer_username_snapshot} -> {self.employee_username_snapshot} "
            f"({self.month}): {self.score}/10"
        )
