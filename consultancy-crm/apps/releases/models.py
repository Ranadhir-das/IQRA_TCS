"""Database model for IQRA TCS Android Caller App releases."""

from django.conf import settings
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models, transaction
from django.db.models import F, Q
from django.utils import timezone

SHA256_HEX_VALIDATOR = RegexValidator(
    regex=r"^[0-9a-f]{64}$",
    message="Must be a 64-character lowercase SHA-256 hex digest.",
)


def release_apk_upload_to(instance: "AppRelease", _filename: str) -> str:
    short_sha = (instance.sha256 or "release")[:12]
    return f"app_releases/iqra-tcs-v{instance.version_code}-{short_sha}.apk"


class AppRelease(models.Model):
    """Stores a verified, signed Android APK build and its rollout policy."""

    version_name = models.CharField(max_length=64)
    version_code = models.PositiveIntegerField(unique=True, db_index=True)
    minimum_version_code = models.PositiveIntegerField(default=1)
    package_name = models.CharField(
        max_length=128,
        default="com.iqracentral.tcs.caller",
    )
    min_sdk_version = models.PositiveIntegerField(default=24)
    target_sdk_version = models.PositiveIntegerField(default=36)
    apk_file = models.FileField(upload_to=release_apk_upload_to, max_length=255)
    sha256 = models.CharField(max_length=64, validators=[SHA256_HEX_VALIDATOR])
    file_size_bytes = models.BigIntegerField()
    mandatory = models.BooleanField(default=False)
    release_notes = models.JSONField(default=list, blank=True)
    is_published = models.BooleanField(default=False, db_index=True)
    published_at = models.DateTimeField(null=True, blank=True)
    uploaded_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        null=True,
        blank=True,
        on_delete=models.SET_NULL,
        related_name="uploaded_app_releases",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-version_code", "-id"]
        constraints = [
            models.CheckConstraint(
                condition=Q(version_code__gte=1),
                name="app_release_version_code_positive",
            ),
            models.CheckConstraint(
                condition=Q(minimum_version_code__gte=1)
                & Q(minimum_version_code__lte=F("version_code")),
                name="app_release_min_version_valid",
            ),
            models.CheckConstraint(
                condition=Q(file_size_bytes__gt=0),
                name="app_release_file_size_positive",
            ),
            models.UniqueConstraint(
                fields=["is_published"],
                condition=Q(is_published=True),
                name="app_release_single_published_uniq",
            ),
        ]

    def clean(self):
        super().clean()
        if self.minimum_version_code < 1 or self.minimum_version_code > self.version_code:
            raise ValidationError(
                {
                    "minimum_version_code": (
                        "Minimum supported build number must be between 1 and this release's version code."
                    )
                }
            )
        if not isinstance(self.release_notes, list) or any(
            not isinstance(item, str) for item in self.release_notes
        ):
            raise ValidationError(
                {"release_notes": "Release notes must be a list of strings."}
            )

    @property
    def file_size_mb(self) -> float:
        return round(self.file_size_bytes / (1024 * 1024), 2)

    def publish(self) -> None:
        """Atomically mark this release as the single published active release."""
        with transaction.atomic():
            AppRelease.objects.select_for_update().filter(is_published=True).exclude(
                pk=self.pk
            ).update(is_published=False, updated_at=timezone.now())
            self.is_published = True
            self.published_at = timezone.now()
            self.save(update_fields=["is_published", "published_at", "updated_at"])

    def unpublish(self) -> None:
        with transaction.atomic():
            self.is_published = False
            self.save(update_fields=["is_published", "updated_at"])

    def __str__(self) -> str:
        state = "PUBLISHED" if self.is_published else "DRAFT"
        return f"IQRA TCS v{self.version_name} (Build {self.version_code}) [{state}]"
