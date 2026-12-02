"""Admissions and caller payout ledger models for IQRA TCS CRM."""

from decimal import Decimal

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import MinValueValidator
from django.db import models
from django.db.models import Q

ADMISSION_SOURCE_VALUES = ("LEAD", "EXTERNAL")
ADMISSION_STATUS_VALUES = ("CONFIRMED", "CANCELLED")
ADMISSION_PAYOUT_STATUS_VALUES = ("PENDING", "PAID", "CANCELLED")
ADMISSION_EVENT_TYPES = ("CREATED", "UPDATED", "PAYOUT_MARKED_PAID", "CANCELLED")


class AdmissionQuerySet(models.QuerySet):
    """QuerySet that prevents accidental hard deletion of admission audit records."""

    def delete(self):
        raise ValidationError(
            "Admission records are permanent financial audit records and cannot be deleted. "
            "Use cancel instead."
        )


class Admission(models.Model):
    """Confirmed or cancelled student admission credited to a calling employee with a ₹ reward amount."""

    class SourceType(models.TextChoices):
        LEAD = "LEAD", "CRM Lead"
        EXTERNAL = "EXTERNAL", "Direct / External"

    class Status(models.TextChoices):
        CONFIRMED = "CONFIRMED", "Confirmed"
        CANCELLED = "CANCELLED", "Cancelled"

    class PayoutStatus(models.TextChoices):
        PENDING = "PENDING", "Pending Payout"
        PAID = "PAID", "Paid"
        CANCELLED = "CANCELLED", "Cancelled"

    objects = AdmissionQuerySet.as_manager()

    source_type = models.CharField(
        max_length=16,
        choices=SourceType.choices,
        default=SourceType.LEAD,
    )
    lead = models.ForeignKey(
        "leads.Lead",
        null=True,
        blank=True,
        on_delete=models.PROTECT,
        related_name="admissions",
    )

    # Attributed calling employee & historical snapshots
    caller = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="credited_admissions",
        db_index=False,
    )
    caller_username_snapshot = models.CharField(max_length=150)
    caller_name_snapshot = models.CharField(max_length=302)

    # Student & course details
    student_name = models.CharField(max_length=200)
    student_phone = models.CharField(max_length=32, db_index=True)
    student_email = models.EmailField(blank=True)
    course_name = models.CharField(max_length=200)
    institute_name = models.CharField(max_length=200, blank=True)
    admission_date = models.DateField(db_index=True)
    student_fee = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
        validators=[MinValueValidator(Decimal("0.00"))],
        help_text="Optional total course or admission fee paid by the student (INR).",
    )

    # Caller incentive / reward amount & payout settlement
    caller_amount = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        validators=[MinValueValidator(Decimal("0.00"))],
        help_text="Amount (INR) awarded to the selected caller for this admission.",
    )
    status = models.CharField(
        max_length=16,
        choices=Status.choices,
        default=Status.CONFIRMED,
    )
    payout_status = models.CharField(
        max_length=16,
        choices=PayoutStatus.choices,
        default=PayoutStatus.PENDING,
    )
    paid_at = models.DateTimeField(null=True, blank=True)
    paid_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.PROTECT,
        related_name="settled_admission_payouts",
    )
    paid_by_username_snapshot = models.CharField(max_length=150, blank=True)
    payout_reference = models.CharField(
        max_length=120,
        blank=True,
        help_text="Optional payment reference such as UPI/UTR/bank transaction ID or voucher.",
    )

    # Notes (explicitly separated into caller-visible vs admin-only)
    notes = models.TextField(
        blank=True,
        help_text="Admission notes visible to the credited caller.",
    )
    admin_notes = models.TextField(
        blank=True,
        help_text="Internal administrator notes (never exposed to calling employees).",
    )

    # Audit & cancellation metadata
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="created_admissions",
    )
    created_by_username_snapshot = models.CharField(max_length=150)
    created_by_name_snapshot = models.CharField(max_length=302)
    cancelled_at = models.DateTimeField(null=True, blank=True)
    cancelled_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.PROTECT,
        related_name="cancelled_admissions",
    )
    cancelled_by_username_snapshot = models.CharField(max_length=150, blank=True)
    cancellation_reason = models.TextField(blank=True)

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        verbose_name = "Admission"
        verbose_name_plural = "Admissions"
        ordering = ["-admission_date", "-created_at", "-id"]
        indexes = [
            models.Index(
                fields=["caller", "status", "admission_date"],
                name="adm_caller_status_date_idx",
            ),
            models.Index(
                fields=["status", "payout_status", "admission_date"],
                name="adm_status_payout_date_idx",
            ),
            models.Index(
                fields=["admission_date", "id"],
                name="adm_date_id_idx",
            ),
        ]
        constraints = [
            models.CheckConstraint(
                condition=Q(source_type__in=ADMISSION_SOURCE_VALUES),
                name="adm_source_type_valid",
            ),
            models.CheckConstraint(
                condition=Q(status__in=ADMISSION_STATUS_VALUES),
                name="adm_status_valid",
            ),
            models.CheckConstraint(
                condition=Q(payout_status__in=ADMISSION_PAYOUT_STATUS_VALUES),
                name="adm_payout_status_valid",
            ),
            models.CheckConstraint(
                condition=Q(caller_amount__gte=Decimal("0.00")),
                name="adm_caller_amount_non_negative",
            ),
            models.CheckConstraint(
                condition=Q(student_fee__isnull=True) | Q(student_fee__gte=Decimal("0.00")),
                name="adm_student_fee_non_negative",
            ),
            models.CheckConstraint(
                condition=(
                    Q(source_type="LEAD", lead__isnull=False)
                    | Q(source_type="EXTERNAL", lead__isnull=True)
                ),
                name="adm_source_lead_consistency",
            ),
            models.CheckConstraint(
                condition=~Q(status="CANCELLED") | Q(payout_status="CANCELLED"),
                name="adm_cancelled_payout_consistency",
            ),
            models.CheckConstraint(
                condition=~Q(payout_status="PAID") | Q(status="CONFIRMED"),
                name="adm_paid_requires_confirmed",
            ),
            models.UniqueConstraint(
                fields=["lead"],
                condition=Q(lead__isnull=False, status="CONFIRMED"),
                name="adm_active_lead_uniq",
            ),
        ]

    def clean(self):
        super().clean()
        if self.source_type == self.SourceType.LEAD and self.lead_id is None:
            raise ValidationError({"lead": "A CRM lead is required when source type is LEAD."})
        if self.source_type == self.SourceType.EXTERNAL and self.lead_id is not None:
            raise ValidationError({"lead": "Direct / external admissions cannot be linked to a CRM lead."})
        if self.caller_amount is None or self.caller_amount < Decimal("0.00"):
            raise ValidationError({"caller_amount": "Caller amount must be 0.00 or greater."})
        if self.student_fee is not None and self.student_fee < Decimal("0.00"):
            raise ValidationError({"student_fee": "Student fee must be 0.00 or greater."})
        if self.status == self.Status.CANCELLED and self.payout_status != self.PayoutStatus.CANCELLED:
            raise ValidationError({"payout_status": "Cancelled admissions must have CANCELLED payout status."})
        if self.payout_status == self.PayoutStatus.PAID and self.status != self.Status.CONFIRMED:
            raise ValidationError({"payout_status": "Only confirmed admissions can be marked as paid."})

    def save(self, *args, **kwargs):
        if self.caller_id and (self._state.adding or not self.caller_username_snapshot):
            self.caller_username_snapshot = self.caller.username
            self.caller_name_snapshot = (
                (self.caller.get_full_name() or "").strip() or self.caller.username
            )
        if self.created_by_id and (self._state.adding or not self.created_by_username_snapshot):
            self.created_by_username_snapshot = self.created_by.username
            self.created_by_name_snapshot = (
                (self.created_by.get_full_name() or "").strip() or self.created_by.username
            )
        self.full_clean()
        super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValidationError(
            "Admission records are permanent financial audit records and cannot be deleted. "
            "Use cancel instead."
        )

    def __str__(self) -> str:
        return f"Admission #{self.pk} — {self.student_name} ({self.caller_username_snapshot}: ₹{self.caller_amount})"


class AdmissionEventQuerySet(models.QuerySet):
    """QuerySet enforcing append-only immutability on admission audit events."""

    def delete(self):
        raise ValidationError("Admission audit events are immutable and cannot be deleted.")

    def update(self, **kwargs):
        raise ValidationError("Admission audit events are immutable and cannot be updated.")


class AdmissionEvent(models.Model):
    """Append-only audit trail for admission creation, edits, payout settlement, and cancellation."""

    class EventType(models.TextChoices):
        CREATED = "CREATED", "Admission Recorded"
        UPDATED = "UPDATED", "Admission Updated"
        PAYOUT_MARKED_PAID = "PAYOUT_MARKED_PAID", "Caller Payout Marked Paid"
        CANCELLED = "CANCELLED", "Admission Cancelled"

    objects = AdmissionEventQuerySet.as_manager()

    admission = models.ForeignKey(
        Admission,
        on_delete=models.PROTECT,
        related_name="events",
    )
    event_type = models.CharField(
        max_length=24,
        choices=EventType.choices,
    )
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        related_name="admission_audit_events",
    )
    actor_username_snapshot = models.CharField(max_length=150, editable=False)
    actor_name_snapshot = models.CharField(max_length=302, editable=False)
    caller_amount_snapshot = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        editable=False,
    )
    payout_status_snapshot = models.CharField(max_length=16, editable=False)
    note = models.TextField(blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        verbose_name = "Admission Event"
        verbose_name_plural = "Admission Events"
        ordering = ["-created_at", "-id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(event_type__in=ADMISSION_EVENT_TYPES),
                name="adm_event_type_valid",
            ),
        ]
        indexes = [
            models.Index(
                fields=["admission", "created_at"],
                name="adm_event_adm_time_idx",
            ),
        ]

    def save(self, *args, **kwargs):
        if not self._state.adding:
            raise ValidationError("Admission audit events are immutable and cannot be modified.")
        if self.actor_id:
            self.actor_username_snapshot = self.actor.username
            self.actor_name_snapshot = (
                (self.actor.get_full_name() or "").strip() or self.actor.username
            )
        self.full_clean()
        super().save(*args, **kwargs)

    def delete(self, *args, **kwargs):
        raise ValidationError("Admission audit events are immutable and cannot be deleted.")

    def __str__(self) -> str:
        return f"Admission #{self.admission_id} {self.event_type} by {self.actor_username_snapshot}"
