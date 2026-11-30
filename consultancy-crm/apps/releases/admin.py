from django.contrib import admin

from .models import AppRelease


@admin.register(AppRelease)
class AppReleaseAdmin(admin.ModelAdmin):
    list_display = (
        "version_name",
        "version_code",
        "minimum_version_code",
        "mandatory",
        "is_published",
        "file_size_bytes",
        "published_at",
        "created_at",
    )
    list_filter = ("is_published", "mandatory")
    readonly_fields = (
        "package_name",
        "version_name",
        "version_code",
        "min_sdk_version",
        "target_sdk_version",
        "sha256",
        "file_size_bytes",
        "published_at",
        "created_at",
        "updated_at",
    )
