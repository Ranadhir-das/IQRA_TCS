from django.urls import path

from .views import PeerAppreciationCollectionView, PeerAppreciationStatusView


app_name = "appreciation_api"

urlpatterns = [
    path("", PeerAppreciationCollectionView.as_view(), name="peer-appreciation-collection"),
    path("status/", PeerAppreciationStatusView.as_view(), name="peer-appreciation-status"),
]
