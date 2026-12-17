from django.db.models import Prefetch, Q
from django.shortcuts import get_object_or_404
from rest_framework import status
from rest_framework.exceptions import ValidationError
from rest_framework.parsers import FormParser, MultiPartParser
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.institutes.imports import import_fee_structure_upload
from apps.institutes.models import Institute, InstituteCourse
from apps.leads.imports import ImportFileError

from .permissions import IsActiveInstituteAdmin, IsActiveInstituteViewer
from .serializers import (
    FeeStructureImportSerializer,
    InstituteCourseSerializer,
    InstituteCourseWriteSerializer,
    InstituteSerializer,
    InstituteWriteSerializer,
)


class InstituteListCreateView(APIView):
    """GET active institutes with courses & fee structures; POST creates institute (Admin)."""

    def get_permissions(self):
        if self.request.method in {"GET", "HEAD"}:
            permission_classes = [IsAuthenticated, IsActiveInstituteViewer]
        else:
            permission_classes = [IsAuthenticated, IsActiveInstituteAdmin]
        return [permission() for permission in permission_classes]

    def get(self, request):
        include_inactive = (
            request.user.is_admin
            and request.query_params.get("include_inactive", "").strip().lower()
            in {"1", "true", "yes"}
        )
        search = (request.query_params.get("search") or "").strip()

        course_qs = InstituteCourse.objects.select_related("institute").order_by(
            "display_order", "name", "id"
        )
        if not include_inactive:
            course_qs = course_qs.filter(is_active=True)

        qs = Institute.objects.all()
        if not include_inactive:
            qs = qs.filter(is_active=True)
        if search:
            qs = qs.filter(
                Q(name__icontains=search)
                | Q(location__icontains=search)
                | Q(code__icontains=search)
                | Q(courses__name__icontains=search)
                | Q(courses__stream__icontains=search)
            ).distinct()

        qs = qs.prefetch_related(
            Prefetch("courses", queryset=course_qs, to_attr="filtered_courses")
        ).order_by("display_order", "name", "id")

        serializer = InstituteSerializer(
            qs,
            many=True,
            context={"include_inactive": include_inactive},
        )
        return Response(
            {
                "count": len(serializer.data),
                "results": serializer.data,
            }
        )

    def post(self, request):
        serializer = InstituteWriteSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        institute = serializer.save(created_by=request.user)
        return Response(
            InstituteSerializer(institute, context={"include_inactive": True}).data,
            status=status.HTTP_201_CREATED,
        )


class InstituteDetailView(APIView):
    """Retrieve institute & course fee structure; PATCH/DELETE for Admin."""

    def get_permissions(self):
        if self.request.method in {"GET", "HEAD"}:
            permission_classes = [IsAuthenticated, IsActiveInstituteViewer]
        else:
            permission_classes = [IsAuthenticated, IsActiveInstituteAdmin]
        return [permission() for permission in permission_classes]

    def get(self, request, pk: int):
        qs = Institute.objects.all()
        if not request.user.is_admin:
            qs = qs.filter(is_active=True)
        course_qs = InstituteCourse.objects.select_related("institute").order_by(
            "display_order", "name", "id"
        )
        if not request.user.is_admin:
            course_qs = course_qs.filter(is_active=True)
        institute = get_object_or_404(
            qs.prefetch_related(
                Prefetch("courses", queryset=course_qs, to_attr="filtered_courses")
            ),
            pk=pk,
        )
        return Response(
            InstituteSerializer(
                institute,
                context={"include_inactive": request.user.is_admin},
            ).data
        )

    def patch(self, request, pk: int):
        institute = get_object_or_404(Institute, pk=pk)
        serializer = InstituteWriteSerializer(institute, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        institute = serializer.save()
        return Response(
            InstituteSerializer(institute, context={"include_inactive": True}).data
        )

    def delete(self, request, pk: int):
        institute = get_object_or_404(Institute, pk=pk)
        institute.delete()
        return Response(status=status.HTTP_204_NO_CONTENT)


class InstituteCourseCreateView(APIView):
    """POST /api/v1/institutes/<pk>/courses/ — add a course & fee structure (Admin)."""

    permission_classes = [IsAuthenticated, IsActiveInstituteAdmin]

    def post(self, request, pk: int):
        institute = get_object_or_404(Institute, pk=pk)
        serializer = InstituteCourseWriteSerializer(
            data=request.data,
            context={"institute": institute},
        )
        serializer.is_valid(raise_exception=True)
        course = serializer.save(institute=institute)
        return Response(
            InstituteCourseSerializer(course).data,
            status=status.HTTP_201_CREATED,
        )


class InstituteCourseDetailView(APIView):
    """PATCH/DELETE /api/v1/institutes/courses/<pk>/ — manage a course & fee structure (Admin)."""

    permission_classes = [IsAuthenticated, IsActiveInstituteAdmin]

    def patch(self, request, pk: int):
        course = get_object_or_404(InstituteCourse.objects.select_related("institute"), pk=pk)
        serializer = InstituteCourseWriteSerializer(
            course,
            data=request.data,
            partial=True,
            context={"institute": course.institute},
        )
        serializer.is_valid(raise_exception=True)
        course = serializer.save()
        return Response(InstituteCourseSerializer(course).data)

    def delete(self, request, pk: int):
        course = get_object_or_404(InstituteCourse, pk=pk)
        course.delete()
        return Response(status=status.HTTP_204_NO_CONTENT)


class FeeStructureImportView(APIView):
    """POST /api/v1/institutes/import-fees/ — upload CSV/XLSX fee structure (Admin)."""

    permission_classes = [IsAuthenticated, IsActiveInstituteAdmin]
    parser_classes = [MultiPartParser, FormParser]

    def post(self, request):
        serializer = FeeStructureImportSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        default_institute = None
        institute_id = serializer.validated_data.get("institute_id")
        if institute_id is not None:
            default_institute = get_object_or_404(Institute, pk=institute_id)
        try:
            summary = import_fee_structure_upload(
                serializer.validated_data["file"],
                actor=request.user,
                default_institute=default_institute,
            )
        except ImportFileError as exc:
            raise ValidationError({"file": str(exc)}) from None

        return Response(
            {
                "rows_processed": summary.rows_processed,
                "institutes_created": summary.institutes_created,
                "institutes_updated": summary.institutes_updated,
                "courses_created": summary.courses_created,
                "courses_updated": summary.courses_updated,
                "skipped_rows": summary.skipped_rows,
                "row_errors": summary.row_errors,
            },
            status=status.HTTP_200_OK,
        )
