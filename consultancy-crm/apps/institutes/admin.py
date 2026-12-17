from django.contrib import admin

from .models import Institute, InstituteCourse


class InstituteCourseInline(admin.TabularInline):
    model = InstituteCourse
    extra = 0
    fields = ("name", "stream", "duration", "total_fee", "is_active", "display_order")


@admin.register(Institute)
class InstituteAdmin(admin.ModelAdmin):
    list_display = ("name", "location", "code", "is_active", "display_order", "updated_at")
    list_filter = ("is_active",)
    search_fields = ("name", "code", "location")
    inlines = [InstituteCourseInline]


@admin.register(InstituteCourse)
class InstituteCourseAdmin(admin.ModelAdmin):
    list_display = ("name", "institute", "stream", "duration", "total_fee", "is_active")
    list_filter = ("is_active", "institute")
    search_fields = ("name", "institute__name", "stream")
