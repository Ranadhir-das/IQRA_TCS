"""URL routing for Employee Stars & Points REST API (/api/v1/recognition/)."""

from django.urls import path

from .views import (
    RecognitionDetailView,
    RecognitionListCreateView,
    RecognitionRevokeView,
    RecognitionSummaryView,
)

urlpatterns = [
    path("", RecognitionListCreateView.as_view(), name="recognition-list-create"),
    path("summary/", RecognitionSummaryView.as_view(), name="recognition-summary"),
    path("<int:pk>/", RecognitionDetailView.as_view(), name="recognition-detail"),
    path("<int:pk>/revoke/", RecognitionRevokeView.as_view(), name="recognition-revoke"),
]
