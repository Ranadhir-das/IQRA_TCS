from django.urls import path

from .views import (
    CallHistoryDetailView,
    CallRecordingStreamView,
    CallRecordingView,
    CallSubmissionView,
)


urlpatterns = [
    path("", CallSubmissionView.as_view(), name="call-submit"),
    path("<int:pk>/", CallHistoryDetailView.as_view(), name="call-history-detail"),
    path("<int:pk>/recording/", CallRecordingView.as_view(), name="call-recording"),
    path(
        "<int:pk>/recording/stream/",
        CallRecordingStreamView.as_view(),
        name="call-recording-stream",
    ),
]
