import re

from rest_framework import serializers

from apps.appreciation.models import MONTH_YYYY_MM_REGEX, PeerAppreciation
from apps.appreciation.services import get_current_appreciation_month


MONTH_PATTERN = re.compile(MONTH_YYYY_MM_REGEX)


class StrictPositiveIntField(serializers.IntegerField):
    """Integer field that rejects booleans, floats, and decimal strings."""

    def to_internal_value(self, data):
        if isinstance(data, bool) or isinstance(data, float):
            self.fail("invalid")
        if isinstance(data, str):
            stripped = data.strip()
            if not re.fullmatch(r"[+-]?\d+", stripped):
                self.fail("invalid")
        return super().to_internal_value(data)


class PeerAppreciationSubmitSerializer(serializers.Serializer):
    employee_id = StrictPositiveIntField(min_value=1)
    score = StrictPositiveIntField(min_value=1, max_value=10)
    client_event_id = serializers.UUIDField(required=False, allow_null=True)

    allowed_fields = frozenset({"employee_id", "score", "client_event_id"})

    def validate(self, attrs):
        if isinstance(self.initial_data, dict):
            if "month" in self.initial_data:
                supplied_month = str(self.initial_data.get("month") or "").strip()
                server_month = get_current_appreciation_month()
                if supplied_month != server_month:
                    raise serializers.ValidationError(
                        {"month": "Month is controlled by the server and cannot be overridden."}
                    )
            unknown = set(self.initial_data.keys()) - self.allowed_fields - {"month"}
            if unknown:
                raise serializers.ValidationError(
                    {field: "This field is not allowed." for field in sorted(unknown)}
                )
        return attrs


class PeerAppreciationResponseSerializer(serializers.ModelSerializer):
    employee_username = serializers.CharField(source="employee_username_snapshot", read_only=True)
    employee_full_name = serializers.CharField(source="employee_name_snapshot", read_only=True)

    class Meta:
        model = PeerAppreciation
        fields = (
            "id",
            "employee_id",
            "employee_username",
            "employee_full_name",
            "month",
            "score",
            "client_event_id",
            "created_at",
        )
        read_only_fields = fields


class AdminPeerAppreciationSerializer(serializers.ModelSerializer):
    reviewer_username = serializers.CharField(source="reviewer_username_snapshot", read_only=True)
    reviewer_full_name = serializers.CharField(source="reviewer_name_snapshot", read_only=True)
    employee_username = serializers.CharField(source="employee_username_snapshot", read_only=True)
    employee_full_name = serializers.CharField(source="employee_name_snapshot", read_only=True)

    class Meta:
        model = PeerAppreciation
        fields = (
            "id",
            "month",
            "score",
            "reviewer_id",
            "reviewer_username",
            "reviewer_full_name",
            "employee_id",
            "employee_username",
            "employee_full_name",
            "created_at",
        )
        read_only_fields = fields


class AdminPeerAppreciationFilterSerializer(serializers.Serializer):
    month = serializers.CharField(required=False)
    employee_id = StrictPositiveIntField(required=False, min_value=1)
    reviewer_id = StrictPositiveIntField(required=False, min_value=1)

    def validate_month(self, value: str) -> str:
        cleaned = value.strip()
        if not MONTH_PATTERN.fullmatch(cleaned):
            raise serializers.ValidationError("Month must be in YYYY-MM format (01 through 12).")
        return cleaned
