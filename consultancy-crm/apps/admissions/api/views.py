"""REST API views for Admissions & Caller Incentives (/api/v1/admissions/)."""

from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework import status
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.pagination import PageNumberPagination
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.api.permissions import IsActiveAuthenticatedUser, IsAdminRole
from apps.admissions.models import Admission
from apps.admissions.services import (
    build_admissions_summary,
    cancel_admission,
    create_admission,
    mark_admission_payout_paid,
    update_admission,
)

from .serializers import (
    AdminAdmissionDetailSerializer,
    AdminAdmissionSerializer,
    AdmissionCancelSerializer,
    AdmissionCreateSerializer,
    AdmissionFilterSerializer,
    AdmissionMarkPaidSerializer,
    AdmissionUpdateSerializer,
    EmployeeAdmissionSerializer,
)


class AdmissionPagination(PageNumberPagination):
    page_size = 20
    page_size_query_param = "page_size"
    max_page_size = 100


def _is_admin(user) -> bool:
    return bool(user and user.is_authenticated and user.is_active and user.is_admin)


def _is_active_employee(user) -> bool:
    return bool(
        user
        and user.is_authenticated
        and user.is_active
        and not user.is_superuser
        and user.role == "EMPLOYEE"
    )


def _extract_filter_params(request, *, is_admin: bool, allow_pagination: bool = True) -> dict:
    base_filters = {"status", "payout_status", "source_type", "date_from", "date_to", "search"}
    allowed = set(base_filters) | {"format"}
    if allow_pagination:
        allowed |= {"page", "page_size"}
    if is_admin:
        allowed.add("caller_id")
        base_filters.add("caller_id")

    query_params = request.query_params
    unknown = set(query_params) - allowed
    if unknown:
        raise ValidationError(
            {field: "This filter is not supported." for field in sorted(unknown)}
        )
    repeated = [name for name in query_params if len(query_params.getlist(name)) > 1]
    if repeated:
        raise ValidationError(
            {name: "Provide each query parameter only once." for name in sorted(repeated)}
        )

    raw = {name: query_params[name] for name in base_filters if name in query_params}
    serializer = AdmissionFilterSerializer(data=raw)
    serializer.is_valid(raise_exception=True)
    return serializer.validated_data


def _apply_admission_filters(queryset, filters: dict):
    if "caller_id" in filters:
        queryset = queryset.filter(caller_id=filters["caller_id"])
    if "status" in filters:
        queryset = queryset.filter(status=filters["status"])
    if "payout_status" in filters:
        queryset = queryset.filter(payout_status=filters["payout_status"])
    if "source_type" in filters:
        queryset = queryset.filter(source_type=filters["source_type"])
    if "date_from" in filters:
        queryset = queryset.filter(admission_date__gte=filters["date_from"])
    if "date_to" in filters:
        queryset = queryset.filter(admission_date__lte=filters["date_to"])
    search = (filters.get("search") or "").strip()
    if search:
        queryset = queryset.filter(
            Q(student_name__icontains=search)
            | Q(student_phone__icontains=search)
            | Q(student_email__icontains=search)
            | Q(course_name__icontains=search)
            | Q(institute_name__icontains=search)
            | Q(caller_name_snapshot__icontains=search)
            | Q(caller_username_snapshot__icontains=search)
            | Q(payout_reference__icontains=search)
        )
    return queryset


class AdmissionListCreateView(APIView):
    """
    GET /api/v1/admissions/  — List admissions (Admin: all; Employee: strictly own).
    POST /api/v1/admissions/ — Create an admission (Admin only).
    """

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]

    def get(self, request):
        user = request.user
        admin_mode = _is_admin(user)
        if not admin_mode and not _is_active_employee(user):
            raise PermissionDenied("Your account is not authorized to view admissions.")

        filters = _extract_filter_params(request, is_admin=admin_mode, allow_pagination=True)
        qs = Admission.objects.select_related("caller", "lead", "created_by")
        if not admin_mode:
            qs = qs.filter(caller=user)
        qs = _apply_admission_filters(qs, filters).order_by("-admission_date", "-created_at", "-id")

        paginator = AdmissionPagination()
        page = paginator.paginate_queryset(qs, request, view=self)
        serializer_cls = AdminAdmissionSerializer if admin_mode else EmployeeAdmissionSerializer
        serializer = serializer_cls(page, many=True)
        return paginator.get_paginated_response(serializer.data)

    def post(self, request):
        if not _is_admin(request.user):
            raise PermissionDenied("Only active administrators can create admissions.")

        serializer = AdmissionCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        admission = create_admission(
            actor=request.user,
            source_type=data["source_type"],
            lead=data.get("lead_id"),
            caller=data["caller_id"],
            caller_amount=data["caller_amount"],
            student_name=data.get("student_name", ""),
            student_phone=data.get("student_phone", ""),
            student_email=data.get("student_email", ""),
            course_name=data.get("course_name", ""),
            institute_name=data.get("institute_name", ""),
            admission_date=data.get("admission_date"),
            student_fee=data.get("student_fee"),
            notes=data.get("notes", ""),
            admin_notes=data.get("admin_notes", ""),
            mark_as_paid=data.get("mark_as_paid", False),
            payout_reference=data.get("payout_reference", ""),
        )
        return Response(
            AdminAdmissionDetailSerializer(admission).data,
            status=status.HTTP_201_CREATED,
        )


class AdmissionSummaryView(APIView):
    """GET /api/v1/admissions/summary/ — Server-computed admission & INR payout totals."""

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]

    def get(self, request):
        user = request.user
        admin_mode = _is_admin(user)
        if not admin_mode and not _is_active_employee(user):
            raise PermissionDenied("Your account is not authorized to view admission summaries.")

        filters = _extract_filter_params(request, is_admin=admin_mode, allow_pagination=False)
        qs = Admission.objects.all()
        if not admin_mode:
            qs = qs.filter(caller=user)
        qs = _apply_admission_filters(qs, filters)
        summary = build_admissions_summary(queryset=qs)
        return Response(summary, status=status.HTTP_200_OK)


class AdmissionDetailView(APIView):
    """
    GET /api/v1/admissions/<pk>/   — Retrieve single admission (Admin: any; Employee: own only).
    PATCH /api/v1/admissions/<pk>/ — Update confirmed admission (Admin only).
    """

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]

    def get(self, request, pk: int):
        user = request.user
        admin_mode = _is_admin(user)
        if not admin_mode and not _is_active_employee(user):
            raise PermissionDenied("Your account is not authorized to view admissions.")

        if admin_mode:
            admission = get_object_or_404(
                Admission.objects.select_related("caller", "lead", "created_by", "paid_by", "cancelled_by")
                .prefetch_related("events"),
                pk=pk,
            )
            return Response(AdminAdmissionDetailSerializer(admission).data, status=status.HTTP_200_OK)

        admission = get_object_or_404(
            Admission.objects.select_related("lead"),
            pk=pk,
            caller=user,
        )
        return Response(EmployeeAdmissionSerializer(admission).data, status=status.HTTP_200_OK)

    def patch(self, request, pk: int):
        if not _is_admin(request.user):
            raise PermissionDenied("Only active administrators can modify admissions.")

        get_object_or_404(Admission, pk=pk)
        serializer = AdmissionUpdateSerializer(data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        kwargs = {}
        if "caller_id" in data:
            kwargs["caller"] = data["caller_id"]
        if "caller_amount" in data:
            kwargs["caller_amount"] = data["caller_amount"]
        for field in (
            "student_name",
            "student_phone",
            "student_email",
            "course_name",
            "institute_name",
            "admission_date",
            "student_fee",
            "notes",
            "admin_notes",
        ):
            if field in data:
                kwargs[field] = data[field]

        updated = update_admission(admission_id=pk, actor=request.user, **kwargs)
        updated = (
            Admission.objects.select_related("caller", "lead", "created_by", "paid_by", "cancelled_by")
            .prefetch_related("events")
            .get(pk=updated.pk)
        )
        return Response(AdminAdmissionDetailSerializer(updated).data, status=status.HTTP_200_OK)


class AdmissionMarkPaidView(APIView):
    """POST /api/v1/admissions/<pk>/mark-paid/ — Mark caller payout as paid (Admin only)."""

    permission_classes = [IsAuthenticated, IsAdminRole]

    def post(self, request, pk: int):
        get_object_or_404(Admission, pk=pk)
        serializer = AdmissionMarkPaidSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        updated = mark_admission_payout_paid(
            admission_id=pk,
            actor=request.user,
            payout_reference=serializer.validated_data.get("payout_reference", ""),
        )
        updated = (
            Admission.objects.select_related("caller", "lead", "created_by", "paid_by", "cancelled_by")
            .prefetch_related("events")
            .get(pk=updated.pk)
        )
        return Response(AdminAdmissionDetailSerializer(updated).data, status=status.HTTP_200_OK)


class AdmissionCancelView(APIView):
    """POST /api/v1/admissions/<pk>/cancel/ — Soft-cancel an admission (Admin only)."""

    permission_classes = [IsAuthenticated, IsAdminRole]

    def post(self, request, pk: int):
        get_object_or_404(Admission, pk=pk)
        serializer = AdmissionCancelSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        updated = cancel_admission(
            admission_id=pk,
            actor=request.user,
            reason=serializer.validated_data.get("reason", ""),
        )
        updated = (
            Admission.objects.select_related("caller", "lead", "created_by", "paid_by", "cancelled_by")
            .prefetch_related("events")
            .get(pk=updated.pk)
        )
        return Response(AdminAdmissionDetailSerializer(updated).data, status=status.HTTP_200_OK)
