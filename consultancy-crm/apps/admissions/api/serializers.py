"""Serializers for Admissions & Caller Incentives REST API (/api/v1/admissions/)."""

from decimal import Decimal

from rest_framework import serializers

from apps.admissions.models import Admission, AdmissionEvent


class AdmissionEventSerializer(serializers.ModelSerializer):
    """Admin-only audit timeline event serializer."""

    event_type_display = serializers.CharField(source="get_event_type_display", read_only=True)

    class Meta:
        model = AdmissionEvent
        fields = [
            "id",
            "event_type",
            "event_type_display",
            "actor_id",
            "actor_username_snapshot",
            "actor_name_snapshot",
            "caller_amount_snapshot",
            "payout_status_snapshot",
            "note",
            "created_at",
        ]
        read_only_fields = fields


class AdminAdmissionSerializer(serializers.ModelSerializer):
    """Full administrator admission representation including internal notes and payout audit."""

    source_type_display = serializers.CharField(source="get_source_type_display", read_only=True)
    status_display = serializers.CharField(source="get_status_display", read_only=True)
    payout_status_display = serializers.CharField(
        source="get_payout_status_display", read_only=True
    )
    lead_id = serializers.IntegerField(read_only=True)
    caller_id = serializers.IntegerField(read_only=True)
    created_by_id = serializers.IntegerField(read_only=True)
    paid_by_id = serializers.IntegerField(read_only=True)
    cancelled_by_id = serializers.IntegerField(read_only=True)

    class Meta:
        model = Admission
        fields = [
            "id",
            "source_type",
            "source_type_display",
            "lead_id",
            "caller_id",
            "caller_username_snapshot",
            "caller_name_snapshot",
            "student_name",
            "student_phone",
            "student_email",
            "course_name",
            "institute_name",
            "admission_date",
            "student_fee",
            "caller_amount",
            "status",
            "status_display",
            "payout_status",
            "payout_status_display",
            "paid_at",
            "paid_by_id",
            "paid_by_username_snapshot",
            "payout_reference",
            "notes",
            "admin_notes",
            "created_by_id",
            "created_by_username_snapshot",
            "created_by_name_snapshot",
            "cancelled_at",
            "cancelled_by_id",
            "cancelled_by_username_snapshot",
            "cancellation_reason",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields


class AdminAdmissionDetailSerializer(AdminAdmissionSerializer):
    """Administrator admission detail representation including immutable audit events."""

    events = AdmissionEventSerializer(many=True, read_only=True)

    class Meta(AdminAdmissionSerializer.Meta):
        fields = [*AdminAdmissionSerializer.Meta.fields, "events"]
        read_only_fields = fields


class EmployeeAdmissionSerializer(serializers.ModelSerializer):
    """
    Strictly allow-listed caller-facing admission serializer.
    Never exposes admin_notes, internal actor IDs, or other employees' data.
    """

    source_type_display = serializers.CharField(source="get_source_type_display", read_only=True)
    status_display = serializers.CharField(source="get_status_display", read_only=True)
    payout_status_display = serializers.CharField(
        source="get_payout_status_display", read_only=True
    )
    lead_id = serializers.IntegerField(read_only=True)
    created_by_name = serializers.CharField(source="created_by_name_snapshot", read_only=True)

    class Meta:
        model = Admission
        fields = [
            "id",
            "source_type",
            "source_type_display",
            "lead_id",
            "student_name",
            "student_phone",
            "student_email",
            "course_name",
            "institute_name",
            "admission_date",
            "student_fee",
            "caller_amount",
            "status",
            "status_display",
            "payout_status",
            "payout_status_display",
            "paid_at",
            "payout_reference",
            "notes",
            "created_by_name",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields


class AdmissionCreateSerializer(serializers.Serializer):
    """Validated admin input payload for creating a new admission."""

    source_type = serializers.ChoiceField(
        choices=Admission.SourceType.choices,
        default=Admission.SourceType.LEAD,
    )
    lead_id = serializers.IntegerField(required=False, allow_null=True, min_value=1)
    caller_id = serializers.IntegerField(min_value=1)
    caller_amount = serializers.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=Decimal("0.00"),
    )
    student_name = serializers.CharField(max_length=200, required=False, allow_blank=True, default="")
    student_phone = serializers.CharField(max_length=32, required=False, allow_blank=True, default="")
    student_email = serializers.EmailField(max_length=254, required=False, allow_blank=True, default="")
    course_name = serializers.CharField(max_length=200, required=False, allow_blank=True, default="")
    institute_name = serializers.CharField(max_length=200, required=False, allow_blank=True, default="")
    admission_date = serializers.DateField(required=False, allow_null=True)
    student_fee = serializers.DecimalField(
        max_digits=12,
        decimal_places=2,
        required=False,
        allow_null=True,
        min_value=Decimal("0.00"),
    )
    notes = serializers.CharField(max_length=2000, required=False, allow_blank=True, default="")
    admin_notes = serializers.CharField(max_length=2000, required=False, allow_blank=True, default="")
    mark_as_paid = serializers.BooleanField(required=False, default=False)
    payout_reference = serializers.CharField(max_length=120, required=False, allow_blank=True, default="")


class AdmissionUpdateSerializer(serializers.Serializer):
    """Validated admin input payload for updating a confirmed admission."""

    caller_id = serializers.IntegerField(required=False, min_value=1)
    caller_amount = serializers.DecimalField(
        max_digits=12,
        decimal_places=2,
        required=False,
        min_value=Decimal("0.00"),
    )
    student_name = serializers.CharField(max_length=200, required=False)
    student_phone = serializers.CharField(max_length=32, required=False)
    student_email = serializers.EmailField(max_length=254, required=False, allow_blank=True)
    course_name = serializers.CharField(max_length=200, required=False)
    institute_name = serializers.CharField(max_length=200, required=False, allow_blank=True)
    admission_date = serializers.DateField(required=False)
    student_fee = serializers.DecimalField(
        max_digits=12,
        decimal_places=2,
        required=False,
        allow_null=True,
        min_value=Decimal("0.00"),
    )
    notes = serializers.CharField(max_length=2000, required=False, allow_blank=True)
    admin_notes = serializers.CharField(max_length=2000, required=False, allow_blank=True)


class AdmissionMarkPaidSerializer(serializers.Serializer):
    """Validated admin input for marking a caller's admission payout as paid."""

    payout_reference = serializers.CharField(
        max_length=120, required=False, allow_blank=True, default=""
    )


class AdmissionCancelSerializer(serializers.Serializer):
    """Validated admin input for soft-cancelling an admission."""

    reason = serializers.CharField(
        max_length=1000, required=False, allow_blank=True, default=""
    )


class AdmissionFilterSerializer(serializers.Serializer):
    """Validated query parameters for listing or summarizing admissions."""

    caller_id = serializers.IntegerField(required=False, min_value=1)
    status = serializers.ChoiceField(choices=Admission.Status.choices, required=False)
    payout_status = serializers.ChoiceField(
        choices=Admission.PayoutStatus.choices, required=False
    )
    source_type = serializers.ChoiceField(
        choices=Admission.SourceType.choices, required=False
    )
    date_from = serializers.DateField(required=False)
    date_to = serializers.DateField(required=False)
    search = serializers.CharField(max_length=120, required=False, allow_blank=True)

    def validate(self, attrs):
        date_from = attrs.get("date_from")
        date_to = attrs.get("date_to")
        if date_from and date_to and date_from > date_to:
            raise serializers.ValidationError(
                {"date_to": "End date cannot be earlier than start date."}
            )
        return attrs
