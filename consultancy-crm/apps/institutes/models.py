"""Institutes, courses, and course-wise fee structures for IQRA TCS CRM."""

from decimal import Decimal

from django.conf import settings
from django.db import models
from django.db.models import Q
from django.db.models.functions import Lower


class Institute(models.Model):
    """Partner educational institute managed by CRM administrators."""

    name = models.CharField(max_length=200)
    code = models.CharField(max_length=50, blank=True, default="")
    location = models.CharField(max_length=200, blank=True, default="")
    description = models.TextField(blank=True, default="")
    is_active = models.BooleanField(default=True, db_index=True)
    display_order = models.PositiveIntegerField(default=0)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="created_institutes",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["display_order", "name", "id"]
        constraints = [
            models.UniqueConstraint(
                Lower("name"),
                name="institute_name_ci_uniq",
            ),
        ]
        indexes = [
            models.Index(fields=["is_active", "display_order", "name"], name="inst_active_order_idx"),
        ]

    def save(self, *args, **kwargs):
        self.name = (self.name or "").strip()
        self.code = (self.code or "").strip()
        self.location = (self.location or "").strip()
        self.description = (self.description or "").strip()
        super().save(*args, **kwargs)

    def __str__(self) -> str:
        return self.name


class InstituteCourse(models.Model):
    """Course and fee structure offered under a specific Institute."""

    institute = models.ForeignKey(
        Institute,
        on_delete=models.CASCADE,
        related_name="courses",
    )
    name = models.CharField(max_length=200)
    stream = models.CharField(max_length=80, blank=True, default="")
    duration = models.CharField(max_length=100, blank=True, default="")
    total_fee = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
    )
    tuition_fee = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
    )
    admission_fee = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
    )
    hostel_fee = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
    )
    other_fee = models.DecimalField(
        max_digits=12,
        decimal_places=2,
        null=True,
        blank=True,
    )
    fee_structure_details = models.TextField(blank=True, default="")
    eligibility = models.CharField(max_length=255, blank=True, default="")
    is_active = models.BooleanField(default=True, db_index=True)
    display_order = models.PositiveIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["display_order", "name", "id"]
        constraints = [
            models.UniqueConstraint(
                models.F("institute"),
                Lower("name"),
                name="institute_course_name_ci_uniq",
            ),
            models.CheckConstraint(
                condition=Q(total_fee__isnull=True) | Q(total_fee__gte=Decimal("0.00")),
                name="inst_course_total_fee_nonneg",
            ),
            models.CheckConstraint(
                condition=Q(tuition_fee__isnull=True) | Q(tuition_fee__gte=Decimal("0.00")),
                name="inst_course_tuition_fee_nonneg",
            ),
            models.CheckConstraint(
                condition=Q(admission_fee__isnull=True) | Q(admission_fee__gte=Decimal("0.00")),
                name="inst_course_adm_fee_nonneg",
            ),
            models.CheckConstraint(
                condition=Q(hostel_fee__isnull=True) | Q(hostel_fee__gte=Decimal("0.00")),
                name="inst_course_hostel_fee_nonneg",
            ),
            models.CheckConstraint(
                condition=Q(other_fee__isnull=True) | Q(other_fee__gte=Decimal("0.00")),
                name="inst_course_other_fee_nonneg",
            ),
        ]
        indexes = [
            models.Index(
                fields=["institute", "is_active", "display_order", "name"],
                name="inst_course_active_idx",
            ),
        ]

    def save(self, *args, **kwargs):
        self.name = (self.name or "").strip()
        self.stream = (self.stream or "").strip()
        self.duration = (self.duration or "").strip()
        self.fee_structure_details = (self.fee_structure_details or "").strip()
        self.eligibility = (self.eligibility or "").strip()
        super().save(*args, **kwargs)

    @property
    def effective_total_fee(self) -> Decimal | None:
        if self.total_fee is not None:
            return self.total_fee
        parts = [
            val
            for val in (self.tuition_fee, self.admission_fee, self.hostel_fee, self.other_fee)
            if val is not None
        ]
        if not parts:
            return None
        return sum(parts, Decimal("0.00"))

    def __str__(self) -> str:
        return f"{self.name} ({self.institute.name})"
