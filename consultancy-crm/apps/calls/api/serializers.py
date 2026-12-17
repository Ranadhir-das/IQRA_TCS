from django.utils import timezone
from django.utils.dateparse import parse_datetime
from rest_framework import serializers

from apps.calls.models import Call, CallOutcome, CallRecording, OUTCOME_CODE_VALIDATOR


class ExplicitOffsetDateTimeField(serializers.DateTimeField):
    default_error_messages = {
        "offset_required": "Use an ISO-8601 timestamp with an explicit timezone offset.",
    }

    def to_internal_value(self, value):
        if not isinstance(value, str):
            self.fail("offset_required")
        parsed = parse_datetime(value)
        if parsed is None or timezone.is_naive(parsed):
            self.fail("offset_required")
        return super().to_internal_value(parsed)


class CallSubmissionSerializer(serializers.Serializer):
    lead_id = serializers.IntegerField(min_value=1)
    client_event_id = serializers.UUIDField()
    outcome_code = serializers.CharField(
        max_length=50,
        validators=[OUTCOME_CODE_VALIDATOR],
    )
    started_at = ExplicitOffsetDateTimeField()
    ended_at = ExplicitOffsetDateTimeField()
    employee_notes = serializers.CharField(
        required=False,
        allow_null=True,
        allow_blank=True,
        max_length=5000,
        trim_whitespace=False,
    )
    interested_stream = serializers.ChoiceField(
        choices=Call.InterestedStream.choices,
        required=False,
        allow_blank=True,
        allow_null=True,
    )
    interested_sub_stream = serializers.ChoiceField(
        choices=Call.InterestedSubStream.choices,
        required=False,
        allow_blank=True,
        allow_null=True,
    )
    interested_institute_ids = serializers.ListField(
        child=serializers.IntegerField(min_value=1),
        required=False,
        allow_empty=True,
        max_length=100,
    )
    interested_course_ids = serializers.ListField(
        child=serializers.IntegerField(min_value=1),
        required=False,
        allow_empty=True,
        max_length=200,
    )

    allowed_fields = frozenset(
        {
            "lead_id",
            "client_event_id",
            "outcome_code",
            "started_at",
            "ended_at",
            "employee_notes",
            "interested_stream",
            "interested_sub_stream",
            "interested_institute_ids",
            "interested_course_ids",
        }
    )

    def validate(self, attrs):
        unknown = set(self.initial_data) - self.allowed_fields
        if unknown:
            raise serializers.ValidationError(
                {field: "This field is not accepted." for field in sorted(unknown)}
            )
        stream = (attrs.get("interested_stream") or "").strip().upper()
        sub_stream = (attrs.get("interested_sub_stream") or "").strip().upper()
        if sub_stream and stream != Call.InterestedStream.SCIENCE:
            raise serializers.ValidationError(
                {
                    "interested_sub_stream": (
                        "Sub-stream is only applicable when Science stream is selected."
                    )
                }
            )
        attrs["interested_stream"] = stream
        attrs["interested_sub_stream"] = sub_stream
        return attrs


class CallSubmissionResponseSerializer(serializers.ModelSerializer):
    lead_id = serializers.IntegerField(read_only=True)
    interested_institutes = serializers.JSONField(
        source="interested_institutes_snapshot",
        read_only=True,
    )
    interested_courses = serializers.JSONField(
        source="interested_courses_snapshot",
        read_only=True,
    )

    class Meta:
        model = Call
        fields = [
            "id",
            "lead_id",
            "client_event_id",
            "outcome_code_snapshot",
            "outcome_label_snapshot",
            "started_at",
            "ended_at",
            "duration_seconds",
            "employee_notes",
            "interested_stream",
            "interested_sub_stream",
            "interested_institutes",
            "interested_courses",
            "created_at",
        ]
        read_only_fields = fields


class CallHistorySerializer(serializers.ModelSerializer):
    lead_id = serializers.IntegerField(read_only=True)
    lead_name = serializers.CharField(source="lead.name", read_only=True)
    has_recording = serializers.SerializerMethodField()
    recording_duration_seconds = serializers.SerializerMethodField()
    interested_institutes = serializers.JSONField(
        source="interested_institutes_snapshot",
        read_only=True,
    )
    interested_courses = serializers.JSONField(
        source="interested_courses_snapshot",
        read_only=True,
    )

    class Meta:
        model = Call
        fields = [
            "id",
            "lead_id",
            "lead_name",
            "caller_username_snapshot",
            "caller_name_snapshot",
            "outcome_code_snapshot",
            "outcome_label_snapshot",
            "started_at",
            "ended_at",
            "duration_seconds",
            "employee_notes",
            "interested_stream",
            "interested_sub_stream",
            "interested_institutes",
            "interested_courses",
            "has_recording",
            "recording_duration_seconds",
            "created_at",
        ]
        read_only_fields = fields

    def get_has_recording(self, obj: Call) -> bool:
        try:
            return obj.recording is not None
        except CallRecording.DoesNotExist:
            return False

    def get_recording_duration_seconds(self, obj: Call) -> int | None:
        try:
            rec = obj.recording
        except CallRecording.DoesNotExist:
            return None
        if rec is None:
            return None
        return rec.duration_seconds


class AdminCallHistorySerializer(CallHistorySerializer):
    caller_id = serializers.IntegerField(read_only=True)

    class Meta(CallHistorySerializer.Meta):
        fields = [
            "id",
            "lead_id",
            "lead_name",
            "caller_id",
            "caller_username_snapshot",
            "caller_name_snapshot",
            "outcome_code_snapshot",
            "outcome_label_snapshot",
            "started_at",
            "ended_at",
            "duration_seconds",
            "employee_notes",
            "interested_stream",
            "interested_sub_stream",
            "interested_institutes",
            "interested_courses",
            "has_recording",
            "recording_duration_seconds",
            "created_at",
        ]
        read_only_fields = fields


class CallRecordingUploadSerializer(serializers.Serializer):
    recording = serializers.FileField()
    duration_seconds = serializers.IntegerField(
        required=False,
        allow_null=True,
        min_value=0,
        max_value=86400,
    )
    source_type = serializers.ChoiceField(
        choices=CallRecording.SourceType.choices,
        required=False,
        default=CallRecording.SourceType.OEM_AUTO_SYNC,
    )
    original_filename = serializers.CharField(
        required=False,
        allow_blank=True,
        max_length=255,
    )


class CallRecordingResponseSerializer(serializers.ModelSerializer):
    call_id = serializers.IntegerField(read_only=True)
    has_recording = serializers.SerializerMethodField()

    class Meta:
        model = CallRecording
        fields = [
            "call_id",
            "has_recording",
            "original_filename",
            "original_format",
            "content_type",
            "source_type",
            "duration_seconds",
            "uploaded_file_size",
            "file_size",
            "source_sha256",
            "sha256",
            "transcoded",
            "created_at",
        ]
        read_only_fields = fields

    def get_has_recording(self, obj: CallRecording) -> bool:
        return True


class CallHistoryFilterSerializer(serializers.Serializer):
    lead_id = serializers.IntegerField(min_value=1, required=False)
    outcome_code = serializers.CharField(
        max_length=50,
        validators=[OUTCOME_CODE_VALIDATOR],
        required=False,
    )
    started_at_from = ExplicitOffsetDateTimeField(required=False)
    started_at_to = ExplicitOffsetDateTimeField(required=False)
    caller_id = serializers.IntegerField(min_value=1, required=False)

    allowed_fields = frozenset(
        {"lead_id", "outcome_code", "started_at_from", "started_at_to", "caller_id"}
    )

    def validate(self, attrs):
        unknown = set(self.initial_data) - self.allowed_fields
        if unknown:
            raise serializers.ValidationError(
                {field: "This filter is not supported." for field in sorted(unknown)}
            )
        start = attrs.get("started_at_from")
        end = attrs.get("started_at_to")
        if start and end and start > end:
            raise serializers.ValidationError(
                {"started_at_to": "Must be greater than or equal to started_at_from."}
            )
        if "caller_id" in attrs and not self.context["request"].user.is_admin:
            raise serializers.ValidationError(
                {"caller_id": "This filter is available to administrators only."}
            )
        return attrs


class CallOutcomeSerializer(serializers.ModelSerializer):
    class Meta:
        model = CallOutcome
        fields = ["id", "code", "label", "is_active", "display_order"]
        read_only_fields = fields


class CallOutcomeCreateSerializer(serializers.Serializer):
    code = serializers.CharField(
        max_length=50,
        validators=[OUTCOME_CODE_VALIDATOR],
    )
    label = serializers.CharField(max_length=200)
    display_order = serializers.IntegerField(min_value=0, max_value=2147483647)
    is_active = serializers.BooleanField(required=False, default=True)

    allowed_fields = frozenset({"code", "label", "display_order", "is_active"})

    def validate(self, attrs):
        unknown = set(self.initial_data) - self.allowed_fields
        if unknown:
            raise serializers.ValidationError(
                {field: "This field is not accepted." for field in sorted(unknown)}
            )
        return attrs

    def validate_code(self, value):
        if CallOutcome.objects.filter(code=value).exists():
            raise serializers.ValidationError("An outcome with this code already exists.")
        return value


class CallOutcomeUpdateSerializer(serializers.Serializer):
    code = serializers.CharField(required=False, write_only=True, max_length=50)
    label = serializers.CharField(required=False, max_length=200)
    is_active = serializers.BooleanField(required=False)
    display_order = serializers.IntegerField(
        required=False,
        min_value=0,
        max_value=2147483647,
    )

    allowed_fields = frozenset({"code", "label", "is_active", "display_order"})

    def validate(self, attrs):
        unknown = set(self.initial_data) - self.allowed_fields
        if unknown:
            raise serializers.ValidationError(
                {field: "This field is not accepted." for field in sorted(unknown)}
            )
        if "code" in self.initial_data:
            raise serializers.ValidationError(
                {"code": "Outcome codes are immutable and cannot be changed."}
            )
        return attrs
