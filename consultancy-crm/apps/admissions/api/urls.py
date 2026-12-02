"""URL routing for Admissions & Caller Incentives REST API (/api/v1/admissions/)."""

from django.urls import path

from .views import (
    AdmissionCancelView,
    AdmissionDetailView,
    AdmissionListCreateView,
    AdmissionMarkPaidView,
    AdmissionSummaryView,
)

urlpatterns = [
    path("", AdmissionListCreateView.as_view(), name="admission-list-create"),
    path("summary/", AdmissionSummaryView.as_view(), name="admission-summary"),
    path("<int:pk>/", AdmissionDetailView.as_view(), name="admission-detail"),
    path("<int:pk>/mark-paid/", AdmissionMarkPaidView.as_view(), name="admission-mark-paid"),
    path("<int:pk>/cancel/", AdmissionCancelView.as_view(), name="admission-cancel"),
]
