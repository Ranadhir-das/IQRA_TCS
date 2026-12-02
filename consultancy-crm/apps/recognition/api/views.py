"""REST API views for Admin-awarded Employee Stars & Points (/api/v1/recognition/)."""

from django.db.models import Q
from django.shortcuts import get_object_or_404
from rest_framework import status
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.pagination import PageNumberPagination
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.api.permissions import IsActiveAuthenticatedUser, IsAdminRole
from apps.recognition.models import EmployeeReward
from apps.recognition.services import (
    build_employee_recognition_summary,
    grant_employee_reward,
    revoke_employee_reward,
)

from .serializers import (
    AdminEmployeeRewardSerializer,
    EmployeeOwnRewardSerializer,
    EmployeeRewardCreateSerializer,
    EmployeeRewardFilterSerializer,
    EmployeeRewardRevokeSerializer,
)


class RecognitionPagination(PageNumberPagination):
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


def _extract_filters(request, *, is_admin: bool, allow_pagination: bool = True) -> dict:
    base_filters = {"award_type", "category", "search"}
    allowed = set(base_filters) | {"format"}
    if allow_pagination:
        allowed |= {"page", "page_size"}
    if is_admin:
        allowed |= {"employee_id", "include_revoked"}
        base_filters |= {"employee_id", "include_revoked"}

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
    serializer = EmployeeRewardFilterSerializer(data=raw)
    serializer.is_valid(raise_exception=True)
    return serializer.validated_data


def _apply_filters(queryset, filters: dict, *, is_admin: bool):
    if is_admin:
        if "employee_id" in filters:
            queryset = queryset.filter(employee_id=filters["employee_id"])
        if not filters.get("include_revoked", False):
            queryset = queryset.filter(is_revoked=False)
    else:
        queryset = queryset.filter(is_revoked=False)

    if "award_type" in filters:
        award_type = filters["award_type"]
        if award_type == EmployeeReward.AwardType.STARS:
            queryset = queryset.filter(Q(award_type="STARS") | Q(award_type="BOTH"))
        elif award_type == EmployeeReward.AwardType.POINTS:
            queryset = queryset.filter(Q(award_type="POINTS") | Q(award_type="BOTH"))
        else:
            queryset = queryset.filter(award_type=award_type)

    if "category" in filters:
        queryset = queryset.filter(category=filters["category"])

    search = (filters.get("search") or "").strip()
    if search:
        q = Q(title__icontains=search) | Q(reason__icontains=search)
        if is_admin:
            q |= (
                Q(employee_name_snapshot__icontains=search)
                | Q(employee_username_snapshot__icontains=search)
                | Q(awarded_by_username_snapshot__icontains=search)
            )
        queryset = queryset.filter(q)

    return queryset


class RecognitionListCreateView(APIView):
    """
    GET /api/v1/recognition/  — List awards (Admin: all; Employee: strictly own active awards).
    POST /api/v1/recognition/ — Grant stars and/or points to an employee (Admin only).
    """

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]

    def get(self, request):
        user = request.user
        admin_mode = _is_admin(user)
        if not admin_mode and not _is_active_employee(user):
            raise PermissionDenied("Your account is not authorized to view recognition awards.")

        filters = _extract_filters(request, is_admin=admin_mode, allow_pagination=True)
        qs = EmployeeReward.objects.all()
        if not admin_mode:
            qs = qs.filter(employee=user)
        qs = _apply_filters(qs, filters, is_admin=admin_mode).order_by("-created_at", "-id")

        paginator = RecognitionPagination()
        page = paginator.paginate_queryset(qs, request, view=self)
        serializer_cls = AdminEmployeeRewardSerializer if admin_mode else EmployeeOwnRewardSerializer
        return paginator.get_paginated_response(serializer_cls(page, many=True).data)

    def post(self, request):
        if not _is_admin(request.user):
            raise PermissionDenied("Only active administrators can award stars or points.")

        serializer = EmployeeRewardCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        data = serializer.validated_data

        reward = grant_employee_reward(
            actor=request.user,
            employee=data["employee_id"],
            stars=data.get("stars", 0),
            points=data.get("points", 0),
            category=data.get("category", EmployeeReward.Category.PERFORMANCE),
            title=data.get("title", ""),
            reason=data.get("reason", ""),
            admin_notes=data.get("admin_notes", ""),
        )
        return Response(
            AdminEmployeeRewardSerializer(reward).data,
            status=status.HTTP_201_CREATED,
        )


class RecognitionSummaryView(APIView):
    """GET /api/v1/recognition/summary/ — Authoritative star & point totals for profile display."""

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]

    def get(self, request):
        user = request.user
        admin_mode = _is_admin(user)
        if not admin_mode and not _is_active_employee(user):
            raise PermissionDenied("Your account is not authorized to view recognition summary.")

        filters = _extract_filters(request, is_admin=admin_mode, allow_pagination=False)
        qs = EmployeeReward.objects.all()
        if not admin_mode:
            qs = qs.filter(employee=user)
        elif "employee_id" in filters:
            qs = qs.filter(employee_id=filters["employee_id"])

        summary = build_employee_recognition_summary(queryset=qs)
        recent_qs = qs.filter(is_revoked=False).order_by("-created_at", "-id")[:5]
        serializer_cls = AdminEmployeeRewardSerializer if admin_mode else EmployeeOwnRewardSerializer
        summary["recent_awards"] = serializer_cls(recent_qs, many=True).data
        return Response(summary, status=status.HTTP_200_OK)


class RecognitionDetailView(APIView):
    """GET /api/v1/recognition/<pk>/ — Retrieve a single award (Admin: any; Employee: own active only)."""

    permission_classes = [IsAuthenticated, IsActiveAuthenticatedUser]

    def get(self, request, pk: int):
        user = request.user
        admin_mode = _is_admin(user)
        if not admin_mode and not _is_active_employee(user):
            raise PermissionDenied("Your account is not authorized to view recognition awards.")

        if admin_mode:
            reward = get_object_or_404(EmployeeReward, pk=pk)
            return Response(AdminEmployeeRewardSerializer(reward).data, status=status.HTTP_200_OK)

        reward = get_object_or_404(
            EmployeeReward,
            pk=pk,
            employee=user,
            is_revoked=False,
        )
        return Response(EmployeeOwnRewardSerializer(reward).data, status=status.HTTP_200_OK)


class RecognitionRevokeView(APIView):
    """POST /api/v1/recognition/<pk>/revoke/ — Soft-revoke a recognition entry (Admin only)."""

    permission_classes = [IsAuthenticated, IsAdminRole]

    def post(self, request, pk: int):
        get_object_or_404(EmployeeReward, pk=pk)
        serializer = EmployeeRewardRevokeSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        revoked = revoke_employee_reward(
            reward_id=pk,
            actor=request.user,
            reason=serializer.validated_data.get("reason", ""),
        )
        return Response(AdminEmployeeRewardSerializer(revoked).data, status=status.HTTP_200_OK)
