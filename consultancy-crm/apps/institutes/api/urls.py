from django.urls import path

from .views import (
    FeeStructureImportView,
    InstituteCourseCreateView,
    InstituteCourseDetailView,
    InstituteDetailView,
    InstituteListCreateView,
)

urlpatterns = [
    path("", InstituteListCreateView.as_view(), name="institute-list-create"),
    path("import-fees/", FeeStructureImportView.as_view(), name="institute-import-fees"),
    path("courses/<int:pk>/", InstituteCourseDetailView.as_view(), name="institute-course-detail"),
    path("<int:pk>/", InstituteDetailView.as_view(), name="institute-detail"),
    path("<int:pk>/courses/", InstituteCourseCreateView.as_view(), name="institute-course-create"),
]
