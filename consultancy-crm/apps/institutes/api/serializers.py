from decimal import Decimal

from rest_framework import serializers

from apps.institutes.models import Institute, InstituteCourse


class InstituteCourseSerializer(serializers.ModelSerializer):
    institute_id = serializers.IntegerField(read_only=True)
    institute_name = serializers.CharField(source="institute.name", read_only=True)
    effective_total_fee = serializers.SerializerMethodField()

    class Meta:
        model = InstituteCourse
        fields = [
            "id",
            "institute_id",
            "institute_name",
            "name",
            "stream",
            "duration",
            "total_fee",
            "effective_total_fee",
            "tuition_fee",
            "admission_fee",
            "hostel_fee",
            "other_fee",
            "fee_structure_details",
            "eligibility",
            "is_active",
            "display_order",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields

    def get_effective_total_fee(self, obj: InstituteCourse) -> str | None:
        val = obj.effective_total_fee
        if val is None:
            return None
        return f"{val:.2f}"


class InstituteSerializer(serializers.ModelSerializer):
    courses = serializers.SerializerMethodField()
    courses_count = serializers.SerializerMethodField()

    class Meta:
        model = Institute
        fields = [
            "id",
            "name",
            "code",
            "location",
            "description",
            "is_active",
            "display_order",
            "courses_count",
            "courses",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields

    def _get_courses(self, obj: Institute) -> list[InstituteCourse]:
        prefetched = getattr(obj, "filtered_courses", None)
        if prefetched is not None:
            return list(prefetched)
        include_inactive = bool(self.context.get("include_inactive", False))
        qs = obj.courses.all()
        if not include_inactive:
            qs = qs.filter(is_active=True)
        return list(qs.order_by("display_order", "name", "id"))

    def get_courses(self, obj: Institute):
        return InstituteCourseSerializer(self._get_courses(obj), many=True).data

    def get_courses_count(self, obj: Institute) -> int:
        return len(self._get_courses(obj))


class InstituteWriteSerializer(serializers.ModelSerializer):
    class Meta:
        model = Institute
        fields = ["name", "code", "location", "description", "is_active", "display_order"]

    def validate_name(self, value: str) -> str:
        cleaned = (value or "").strip()
        if not cleaned:
            raise serializers.ValidationError("Institute name is required.")
        qs = Institute.objects.filter(name__iexact=cleaned)
        if self.instance is not None:
            qs = qs.exclude(pk=self.instance.pk)
        if qs.exists():
            raise serializers.ValidationError("An institute with this name already exists.")
        return cleaned


class InstituteCourseWriteSerializer(serializers.ModelSerializer):
    total_fee = serializers.DecimalField(
        max_digits=12, decimal_places=2, min_value=Decimal("0.00"), required=False, allow_null=True
    )
    tuition_fee = serializers.DecimalField(
        max_digits=12, decimal_places=2, min_value=Decimal("0.00"), required=False, allow_null=True
    )
    admission_fee = serializers.DecimalField(
        max_digits=12, decimal_places=2, min_value=Decimal("0.00"), required=False, allow_null=True
    )
    hostel_fee = serializers.DecimalField(
        max_digits=12, decimal_places=2, min_value=Decimal("0.00"), required=False, allow_null=True
    )
    other_fee = serializers.DecimalField(
        max_digits=12, decimal_places=2, min_value=Decimal("0.00"), required=False, allow_null=True
    )

    class Meta:
        model = InstituteCourse
        fields = [
            "name",
            "stream",
            "duration",
            "total_fee",
            "tuition_fee",
            "admission_fee",
            "hostel_fee",
            "other_fee",
            "fee_structure_details",
            "eligibility",
            "is_active",
            "display_order",
        ]

    def validate_name(self, value: str) -> str:
        cleaned = (value or "").strip()
        if not cleaned:
            raise serializers.ValidationError("Course name is required.")
        institute = self.context.get("institute") or getattr(self.instance, "institute", None)
        if institute is not None:
            qs = InstituteCourse.objects.filter(institute=institute, name__iexact=cleaned)
            if self.instance is not None:
                qs = qs.exclude(pk=self.instance.pk)
            if qs.exists():
                raise serializers.ValidationError(
                    "This course already exists under the selected institute."
                )
        return cleaned


class FeeStructureImportSerializer(serializers.Serializer):
    file = serializers.FileField()
    institute_id = serializers.IntegerField(required=False, allow_null=True, min_value=1)
