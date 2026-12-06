import json

from django.core.files.base import ContentFile
from django.db import IntegrityError, transaction
from django.db.models import QuerySet
from django.shortcuts import get_object_or_404
from rest_framework import generics, status
from rest_framework.exceptions import ValidationError
from rest_framework.parsers import FormParser, MultiPartParser
from rest_framework.permissions import IsAuthenticated
from rest_framework.renderers import BaseRenderer, JSONRenderer
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.calls.audio_utils import (
    AudioValidationError,
    sanitize_original_filename,
    validate_and_process_recording,
)
from apps.calls.models import Call, CallOutcome, CallRecording
from apps.calls.recordings import build_recording_stream_response
from apps.leads.api.serializers import LeadPagination

from apps.calls.services import (
    delete_call_record,
    delete_call_recording,
    submit_call,
)

from .permissions import (
    IsActiveCallAdmin,
    IsActiveCallHistoryUser,
    IsCallSubmitter,
)
from .serializers import (
    AdminCallHistorySerializer,
    CallHistoryFilterSerializer,
    CallHistorySerializer,
    CallOutcomeCreateSerializer,
    CallOutcomeSerializer,
    CallOutcomeUpdateSerializer,
    CallRecordingResponseSerializer,
    CallRecordingUploadSerializer,
    CallSubmissionResponseSerializer,
    CallSubmissionSerializer,
)


class CallSubmissionView(generics.ListAPIView):
    """Call collection endpoint: employee submission plus scoped history list."""

    serializer_class = CallHistorySerializer
    pagination_class = LeadPagination
    permission_classes = [IsAuthenticated, IsCallSubmitter]

    allowed_query_params = frozenset(
        {
            "lead_id",
            "outcome_code",
            "started_at_from",
            "started_at_to",
            "caller_id",
            "page",
            "page_size",
            "format",
        }
    )
    filter_params = frozenset(
        {"lead_id", "outcome_code", "started_at_from", "started_at_to", "caller_id"}
    )

    def get_permissions(self):
        if self.request.method == "DELETE":
            permission_classes = [IsAuthenticated, IsActiveCallAdmin]
        elif self.request.method in {"GET", "HEAD"}:
            permission_classes = [IsAuthenticated, IsActiveCallHistoryUser]
        else:
            permission_classes = [IsAuthenticated, IsCallSubmitter]
        return [permission() for permission in permission_classes]

    def get_serializer_class(self):
        if self.request.user.is_admin:
            return AdminCallHistorySerializer
        return CallHistorySerializer

    def get_filters(self):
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
        data = {name: query_params[name] for name in self.filter_params if name in query_params}
        serializer = CallHistoryFilterSerializer(data=data, context={"request": self.request})
        serializer.is_valid(raise_exception=True)
        return serializer.validated_data

    def get_queryset(self) -> QuerySet[Call]:
        filters = self.get_filters()
        user = self.request.user
        queryset = Call.objects.all()
        if not user.is_admin:
            queryset = queryset.filter(caller=user)
        elif "caller_id" in filters:
            queryset = queryset.filter(caller_id=filters["caller_id"])

        if "lead_id" in filters:
            queryset = queryset.filter(lead_id=filters["lead_id"])
        if "outcome_code" in filters:
            queryset = queryset.filter(outcome_code_snapshot=filters["outcome_code"])
        if "started_at_from" in filters:
            queryset = queryset.filter(started_at__gte=filters["started_at_from"])
        if "started_at_to" in filters:
            queryset = queryset.filter(started_at__lte=filters["started_at_to"])

        return queryset.select_related("lead", "recording").order_by("-started_at", "-id")

    def post(self, request):
        serializer = CallSubmissionSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        call, created = submit_call(
            caller=request.user,
            **serializer.validated_data,
        )
        response_serializer = CallSubmissionResponseSerializer(call)
        return Response(
            response_serializer.data,
            status=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
        )


class CallHistoryDetailView(generics.RetrieveAPIView):
    serializer_class = CallHistorySerializer
    permission_classes = [IsAuthenticated, IsActiveCallHistoryUser]
    lookup_url_kwarg = "pk"

    def get_permissions(self):
        permission_classes = (
            [IsAuthenticated, IsActiveCallAdmin]
            if self.request.method == "DELETE"
            else [IsAuthenticated, IsActiveCallHistoryUser]
        )
        return [permission() for permission in permission_classes]

    def get_serializer_class(self):
        if self.request.user.is_admin:
            return AdminCallHistorySerializer
        return CallHistorySerializer

    def get_queryset(self) -> QuerySet[Call]:
        queryset = Call.objects.all()
        if not self.request.user.is_admin:
            queryset = queryset.filter(caller=self.request.user)
        return queryset.select_related("lead", "recording")

    def delete(self, request, pk: int):
        delete_call_record(call_id=pk, actor=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


class CallOutcomeListView(generics.ListAPIView):
    serializer_class = CallOutcomeSerializer
    permission_classes = [IsAuthenticated, IsActiveCallHistoryUser]

    def get_permissions(self):
        permission_classes = (
            [IsAuthenticated, IsActiveCallHistoryUser]
            if self.request.method in {"GET", "HEAD"}
            else [IsAuthenticated, IsActiveCallAdmin]
        )
        return [permission() for permission in permission_classes]

    def get_queryset(self) -> QuerySet[CallOutcome]:
        queryset = CallOutcome.objects.all()
        if not self.request.user.is_admin:
            queryset = queryset.filter(is_active=True)
        return queryset.order_by("display_order", "label", "id")

    def post(self, request):
        serializer = CallOutcomeCreateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        try:
            with transaction.atomic():
                outcome = CallOutcome.objects.create(**serializer.validated_data)
        except IntegrityError:
            # The unique constraint is the final guard against concurrent code reuse.
            raise ValidationError(
                {"code": "An outcome with this code already exists."}
            ) from None
        return Response(
            CallOutcomeSerializer(outcome).data,
            status=status.HTTP_201_CREATED,
        )


class CallOutcomeDetailView(APIView):
    permission_classes = [IsAuthenticated, IsActiveCallAdmin]

    def patch(self, request, pk):
        if "code" in request.data:
            raise ValidationError(
                {"code": "Outcome codes are immutable and cannot be changed."}
            )
        serializer = CallOutcomeUpdateSerializer(data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)

        with transaction.atomic():
            outcome = get_object_or_404(
                CallOutcome.objects.select_for_update(),
                pk=pk,
            )
            for field, value in serializer.validated_data.items():
                setattr(outcome, field, value)
            if serializer.validated_data:
                outcome.save(
                    update_fields=[*serializer.validated_data.keys(), "updated_at"]
                )

        return Response(CallOutcomeSerializer(outcome).data)


class CallRecordingView(APIView):
    """Upload and check recording sync status for a logged outgoing CRM call.

    - POST /api/v1/calls/<pk>/recording/: Active employee uploads the audio file
      for their own outgoing call. Strictly verifies format, magic bytes, size,
      and SHA-256 digest. Exact duplicate uploads (matching source_sha256 +
      uploaded_file_size) return HTTP 200 idempotently so the mobile client can
      safely confirm receipt and remove the local file from phone storage.
    - GET /api/v1/calls/<pk>/recording/: Returns lightweight recording metadata
      (never exposes raw storage paths or public URLs).
    """

    parser_classes = [MultiPartParser, FormParser]

    def get_permissions(self):
        if self.request.method == "DELETE":
            permission_classes = [IsAuthenticated, IsActiveCallAdmin]
        elif self.request.method in {"GET", "HEAD"}:
            permission_classes = [IsAuthenticated, IsActiveCallHistoryUser]
        else:
            permission_classes = [IsAuthenticated, IsCallSubmitter]
        return [permission() for permission in permission_classes]

    def get(self, request, pk: int):
        qs = Call.objects.select_related("recording")
        if not request.user.is_admin:
            qs = qs.filter(caller=request.user)
        call = get_object_or_404(qs, pk=pk)

        try:
            recording = call.recording
        except CallRecording.DoesNotExist:
            return Response(
                {
                    "call_id": call.pk,
                    "has_recording": False,
                }
            )
        return Response(CallRecordingResponseSerializer(recording).data)

    def post(self, request, pk: int):
        # Strictly restrict uploads to the owning active employee (return 404 for others).
        call_check = get_object_or_404(
            Call.objects.only("id", "caller_id"),
            pk=pk,
            caller=request.user,
        )

        serializer = CallRecordingUploadSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)

        uploaded_file = serializer.validated_data["recording"]
        raw_filename = (
            serializer.validated_data.get("original_filename")
            or getattr(uploaded_file, "name", "")
            or "recording.m4a"
        )
        safe_filename = sanitize_original_filename(raw_filename)
        source_type = serializer.validated_data.get(
            "source_type", CallRecording.SourceType.OEM_AUTO_SYNC
        )
        client_duration = serializer.validated_data.get("duration_seconds")

        try:
            processed = validate_and_process_recording(uploaded_file, safe_filename)
        except AudioValidationError as exc:
            raise ValidationError({"recording": str(exc)}) from None

        resolved_duration = (
            processed.probed_duration_seconds
            if processed.probed_duration_seconds is not None
            else client_duration
        )

        saved_storage_name: str | None = None
        try:
            with transaction.atomic():
                call = get_object_or_404(
                    Call.objects.select_for_update(of=("self",)),
                    pk=call_check.pk,
                    caller=request.user,
                )
                existing = CallRecording.objects.filter(call=call).first()
                if existing is not None:
                    if (
                        existing.source_sha256 == processed.source_sha256
                        and existing.uploaded_file_size == processed.uploaded_file_size
                    ):
                        return Response(
                            CallRecordingResponseSerializer(existing).data,
                            status=status.HTTP_200_OK,
                        )
                    return Response(
                        {"detail": "A different recording is already attached to this call."},
                        status=status.HTTP_409_CONFLICT,
                    )

                recording = CallRecording(
                    call=call,
                    original_filename=safe_filename,
                    original_format=processed.original_format,
                    content_type=processed.content_type,
                    source_type=source_type,
                    duration_seconds=resolved_duration,
                    uploaded_file_size=processed.uploaded_file_size,
                    file_size=processed.file_size,
                    source_sha256=processed.source_sha256,
                    sha256=processed.sha256,
                    transcoded=processed.transcoded,
                    uploaded_by=request.user,
                )
                storage_filename = f"call_{call.pk}{processed.extension}"
                recording.audio_file.save(
                    storage_filename,
                    ContentFile(processed.data),
                    save=False,
                )
                saved_storage_name = recording.audio_file.name
                recording.save()
        except Exception:
            if saved_storage_name:
                try:
                    CallRecording._meta.get_field("audio_file").storage.delete(saved_storage_name)
                except Exception:
                    pass
            raise

        return Response(
            CallRecordingResponseSerializer(recording).data,
            status=status.HTTP_201_CREATED,
        )

    def delete(self, request, pk: int):
        delete_call_recording(call_id=pk, actor=request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


class AudioWildcardRenderer(BaseRenderer):
    """Allow DRF content negotiation for audio/* Accept headers on recording streams."""

    media_type = "audio/*"
    format = "audio"
    charset = None
    render_style = "binary"

    def render(self, data, accepted_media_type=None, renderer_context=None):
        if data is None:
            return b""
        if isinstance(data, (bytes, bytearray)):
            return bytes(data)
        return json.dumps(data).encode("utf-8")


class AnyBinaryRenderer(AudioWildcardRenderer):
    """Fallback wildcard binary renderer so mobile HTTP clients never hit HTTP 406."""

    media_type = "*/*"
    format = "bin"


class CallRecordingStreamView(APIView):
    """GET /api/v1/calls/<pk>/recording/stream/ — Authenticated audio stream for caller playback.

    - Supports HTTP Range (206 Partial Content) via build_recording_stream_response.
    - Active callers (EMPLOYEE / MANAGER) may stream ONLY recordings of their own logged calls.
    - Active admins may stream any call recording.
    - Returns generic 404 for missing or non-owned recordings (no enumeration).
    - Keeps phone storage clean: mobile streams on-demand without persisting audio permanently.
    """

    permission_classes = [IsAuthenticated, IsActiveCallHistoryUser]
    renderer_classes = [JSONRenderer, AudioWildcardRenderer, AnyBinaryRenderer]

    def get(self, request, pk: int):
        qs = CallRecording.objects.select_related("call")
        if not request.user.is_admin:
            qs = qs.filter(call__caller=request.user)
        recording = get_object_or_404(qs, call_id=pk)
        return build_recording_stream_response(recording, request=request, download=False)
