"""Serializers for Employee Stars & Points REST API (/api/v1/recognition/)."""

from rest_framework import serializers

from apps.recognition.models import (
    EmployeeReward,
    MAX_POINTS_PER_ENTRY,
    MAX_STARS_PER_ENTRY,
    MIN_POINTS_PER_ENTRY,
    MIN_STARS_PER_ENTRY,
)


class AdminEmployeeRewardSerializer(serializers.ModelSerializer):
    """Full administrator view of a star/point recognition award including internal notes."""

    award_type_display = serializers.CharField(source="get_award_type_display", read_only=True)
    category_display = serializers.CharField(source="get_category_display", read_only=True)
    employee_id = serializers.IntegerField(read_only=True)
    awarded_by_id = serializers.IntegerField(read_only=True)
    revoked_by_id = serializers.IntegerField(read_only=True)

    class Meta:
        model = EmployeeReward
        fields = [
            "id",
            "employee_id",
            "employee_username_snapshot",
            "employee_name_snapshot",
            "award_type",
            "award_type_display",
            "category",
            "category_display",
            "stars",
            "points",
            "title",
            "reason",
            "admin_notes",
            "awarded_by_id",
            "awarded_by_username_snapshot",
            "awarded_by_name_snapshot",
            "is_revoked",
            "revoked_at",
            "revoked_by_id",
            "revoked_by_username_snapshot",
            "revocation_reason",
            "created_at",
        ]
        read_only_fields = fields


class EmployeeOwnRewardSerializer(serializers.ModelSerializer):
    """
    Strictly allow-listed employee-facing recognition serializer.
    Never exposes admin_notes, internal actor IDs, or revoked records.
    """

    award_type_display = serializers.CharField(source="get_award_type_display", read_only=True)
    category_display = serializers.CharField(source="get_category_display", read_only=True)
    awarded_by_name = serializers.CharField(source="awarded_by_name_snapshot", read_only=True)

    class Meta:
        model = EmployeeReward
        fields = [
            "id",
            "award_type",
            "award_type_display",
            "category",
            "category_display",
            "stars",
            "points",
            "title",
            "reason",
            "awarded_by_name",
            "created_at",
        ]
        read_only_fields = fields


class EmployeeRewardCreateSerializer(serializers.Serializer):
    """Validated admin payload for granting stars and/or points to an employee."""

    employee_id = serializers.IntegerField(min_value=1)
    stars = serializers.IntegerField(
        required=False,
        default=0,
        min_value=MIN_STARS_PER_ENTRY,
        max_value=MAX_STARS_PER_ENTRY,
    )
    points = serializers.IntegerField(
        required=False,
        default=0,
        min_value=MIN_POINTS_PER_ENTRY,
        max_value=MAX_POINTS_PER_ENTRY,
    )
    category = serializers.ChoiceField(
        choices=EmployeeReward.Category.choices,
        required=False,
        default=EmployeeReward.Category.PERFORMANCE,
    )
    title = serializers.CharField(max_length=120, required=False, allow_blank=True, default="")
    reason = serializers.CharField(max_length=2000, required=False, allow_blank=True, default="")
    admin_notes = serializers.CharField(
        max_length=2000, required=False, allow_blank=True, default=""
    )

    def validate(self, attrs):
        if attrs.get("stars", 0) == 0 and attrs.get("points", 0) == 0:
            raise serializers.ValidationError(
                "Provide at least 1 star or non-zero points to award."
            )
        return attrs


class EmployeeRewardRevokeSerializer(serializers.Serializer):
    """Validated admin payload for soft-revoking a recognition entry."""

    reason = serializers.CharField(max_length=1000, required=False, allow_blank=True, default="")


class EmployeeRewardFilterSerializer(serializers.Serializer):
    """Validated filter parameters for listing recognition entries."""

    employee_id = serializers.IntegerField(required=False, min_value=1)
    award_type = serializers.ChoiceField(choices=EmployeeReward.AwardType.choices, required=False)
    category = serializers.ChoiceField(choices=EmployeeReward.Category.choices, required=False)
    include_revoked = serializers.BooleanField(required=False, default=False)
    search = serializers.CharField(max_length=120, required=False, allow_blank=True)
