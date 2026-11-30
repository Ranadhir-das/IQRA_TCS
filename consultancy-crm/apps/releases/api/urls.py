from django.urls import path

from .views import AppUpdateDownloadView, AppUpdateMetadataView

urlpatterns = [
    path("", AppUpdateMetadataView.as_view(), name="app-update-metadata"),
    path("download/", AppUpdateDownloadView.as_view(), name="app-update-download"),
]
