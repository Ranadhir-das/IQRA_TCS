from django.urls import path

from .views import (
    AdminDashboardSummaryView,
    CallerPerformanceView,
    EmployeePerformanceReportView,
    EmployeeWorkspaceSummaryView,
    ReportExportView,
)

urlpatterns = [
    path(
        "dashboard/",
        AdminDashboardSummaryView.as_view(),
        name="report-dashboard-summary",
    ),
    path(
        "employees/",
        EmployeePerformanceReportView.as_view(),
        name="report-employee-performance",
    ),
    path(
        "employee-summary/",
        EmployeeWorkspaceSummaryView.as_view(),
        name="report-employee-workspace-summary",
    ),
    path(
        "my-performance/",
        CallerPerformanceView.as_view(),
        name="report-caller-performance",
    ),
    path(
        "export/",
        ReportExportView.as_view(),
        name="report-export",
    ),
]
