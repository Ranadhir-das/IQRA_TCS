from django.db.models import Avg, Count, QuerySet
from rest_framework import generics, status
from rest_framework.exceptions import ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.appreciation.models import PeerAppreciation
from apps.appreciation.services import (
    get_current_appreciation_month,
    get_employee_appreciation_status,
    submit_peer_appreciation,
)
from apps.leads.api.serializers import LeadPagination

from .permissions import IsActiveAppreciationAdmin, IsActiveAppreciationEmployee
from .serializers import (
    AdminPeerAppreciationFilterSerializer,
    AdminPeerAppreciationSerializer,
    PeerAppreciationResponseSerializer,
    PeerAppreciationSubmitSerializer,
)


class PeerAppreciationStatusView(APIView):
    """Employee-only status endpoint returning current review cycle, pending peers, and received aggregate."""

    permission_classes = [IsAuthenticated, IsActiveAppreciationEmployee]

    def get(self, request):
        payload = get_employee_appreciation_status(reviewer=request.user)
        return Response(payload, status=status.HTTP_200_OK)


class PeerAppreciationCollectionView(generics.ListAPIView):
    """
    GET  /api/v1/peer-appreciation/ -> Admin-only audit list + monthly aggregates.
    POST /api/v1/peer-appreciation/ -> Employee-only monthly peer rating submission.
    """

    serializer_class = AdminPeerAppreciationSerializer
    pagination_class = LeadPagination
    permission_classes = [IsAuthenticated, IsActiveAppreciationAdmin]

    allowed_query_params = frozenset(
        {"month", "employee_id", "reviewer_id", "page", "page_size", "format"}
    )
    filter_params = frozenset({"month", "employee_id", "reviewer_id"})

    def get_permissions(self):
        if self.request.method in {"GET", "HEAD"}:
            permission_classes = [IsAuthenticated, IsActiveAppreciationAdmin]
        else:
            permission_classes = [IsAuthenticated, IsActiveAppreciationEmployee]
        return [permission() for permission in permission_classes]

    def get_filters(self) -> dict:
        query_params = self.request.query_params
        unknown = set(query_params) - self.allowed_query_params
        if unknown:
            raise ValidationError(
                {field: "This filter is not supported." for field in sorted(unknown)}
            )
        repeated = [
            name for name in query_params if len(query_params.getlist(name)) > 1
        ]
        if repeated:
            raise ValidationError(
                {name: "Provide each filter only once." for name in sorted(repeated)}
            )
        data = {
            name: query_params[name]
            for name in self.filter_params
            if name in query_params and query_params[name] != ""
        }
        serializer = AdminPeerAppreciationFilterSerializer(data=data)
        serializer.is_valid(raise_exception=True)
        return serializer.validated_data

    def get_queryset(self) -> QuerySet[PeerAppreciation]:
        filters = self.get_filters()
        queryset = PeerAppreciation.objects.all()
        if "month" in filters:
            queryset = queryset.filter(month=filters["month"])
        if "employee_id" in filters:
            queryset = queryset.filter(employee_id=filters["employee_id"])
        if "reviewer_id" in filters:
            queryset = queryset.filter(reviewer_id=filters["reviewer_id"])
        return queryset.order_by("-month", "-created_at", "-id")

    def list(self, request, *args, **kwargs):
        filters = self.get_filters()
        queryset = self.filter_queryset(self.get_queryset())

        overall = queryset.aggregate(
            average_score=Avg("score"),
            total_submissions=Count("id"),
        )
        total_submissions = int(overall["total_submissions"] or 0)
        avg_raw = overall["average_score"]
        overall_average_score = (
            round(float(avg_raw), 2) if total_submissions > 0 and avg_raw is not None else None
        )

        per_employee_rows = (
            queryset.values(
                "employee_id",
                "employee_username_snapshot",
                "employee_name_snapshot",
            )
            .annotate(
                average_score=Avg("score"),
                review_count=Count("id"),
            )
            .order_by("-average_score", "-review_count", "employee_name_snapshot", "employee_id")
        )
        employee_aggregates = [
            {
                "employee_id": row["employee_id"],
                "employee_username": row["employee_username_snapshot"],
                "employee_full_name": row["employee_name_snapshot"],
                "average_score": round(float(row["average_score"]), 2)
                if row["average_score"] is not None
                else None,
                "review_count": int(row["review_count"] or 0),
            }
            for row in per_employee_rows
        ]

        page = self.paginate_queryset(queryset)
        serializer = self.get_serializer(page if page is not None else queryset, many=True)
        if page is not None:
            paginated = self.get_paginated_response(serializer.data)
            paginated.data["summary"] = {
                "month": filters.get("month") or get_current_appreciation_month(),
                "total_submissions": total_submissions,
                "overall_average_score": overall_average_score,
                "employee_aggregates": employee_aggregates,
            }
            return paginated

        return Response(
            {
                "count": total_submissions,
                "next": None,
                "previous": None,
                "results": serializer.data,
                "summary": {
                    "month": filters.get("month") or get_current_appreciation_month(),
                    "total_submissions": total_submissions,
                    "overall_average_score": overall_average_score,
                    "employee_aggregates": employee_aggregates,
                },
            }
        )

    def post(self, request):
        serializer = PeerAppreciationSubmitSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        header_event_id = request.headers.get("Idempotency-Key", "").strip()
        body_event_id = serializer.validated_data.get("client_event_id")
        if header_event_id:
            from uuid import UUID

            try:
                parsed_header_uuid = UUID(header_event_id)
            except ValueError:
                raise ValidationError(
                    {"client_event_id": "Idempotency-Key header must be a valid UUID."}
                ) from None
            if body_event_id is not None and body_event_id != parsed_header_uuid:
                raise ValidationError(
                    {
                        "client_event_id": (
                            "Idempotency-Key header must match client_event_id in request body."
                        )
                    }
                )
            client_event_id = parsed_header_uuid
        else:
            client_event_id = body_event_id

        appreciation, created = submit_peer_appreciation(
            reviewer=request.user,
            employee_id=serializer.validated_data["employee_id"],
            score=serializer.validated_data["score"],
            client_event_id=client_event_id,
        )
        response_data = PeerAppreciationResponseSerializer(appreciation).data
        return Response(
            response_data,
            status=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
        )
