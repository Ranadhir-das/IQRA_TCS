from django.db import migrations


def _resolve_status(current_status: str, outcome_code: str) -> str:
    if current_status == "CONVERTED":
        return "CONVERTED"
    normalized = (outcome_code or "").strip().upper()
    if not normalized:
        return "CONTACTED" if current_status == "NEW" else current_status
    if normalized in {"CONVERTED", "ADMITTED", "ADMISSION_CONFIRMED"}:
        return "CONVERTED"
    if (
        normalized == "NOT_INTERESTED"
        or "NOT_INTERESTED" in normalized
        or "UNINTERESTED" in normalized
    ):
        return "NOT_INTERESTED"
    if normalized == "INTERESTED" or "INTERESTED" in normalized:
        return "INTERESTED"
    if current_status == "NEW":
        return "CONTACTED"
    return current_status


def backfill_lead_status_from_calls(apps, schema_editor):
    Lead = apps.get_model("leads", "Lead")
    Call = apps.get_model("calls", "Call")
    db_alias = schema_editor.connection.alias

    new_lead_ids = list(
        Lead.objects.using(db_alias)
        .filter(status="NEW", calls__isnull=False)
        .values_list("id", flat=True)
        .distinct()
    )
    if not new_lead_ids:
        return

    calls_by_lead = {}
    for lead_id, outcome_code in (
        Call.objects.using(db_alias)
        .filter(lead_id__in=new_lead_ids)
        .order_by("lead_id", "started_at", "id")
        .values_list("lead_id", "outcome_code_snapshot")
    ):
        calls_by_lead.setdefault(lead_id, []).append(outcome_code)

    leads_to_update = []
    for lead in Lead.objects.using(db_alias).filter(id__in=new_lead_ids):
        status = lead.status
        for code in calls_by_lead.get(lead.id, []):
            status = _resolve_status(status, code)
        if status != lead.status:
            lead.status = status
            leads_to_update.append(lead)

    if leads_to_update:
        Lead.objects.using(db_alias).bulk_update(
            leads_to_update, ["status"], batch_size=500
        )


class Migration(migrations.Migration):

    dependencies = [
        ("leads", "0012_stagedleadimport_batch_name_and_more"),
        ("calls", "0005_callrecording"),
    ]

    operations = [
        migrations.RunPython(
            backfill_lead_status_from_calls,
            migrations.RunPython.noop,
        ),
    ]
