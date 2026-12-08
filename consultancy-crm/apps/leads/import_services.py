"""Transactional lifecycle for staged lead imports, import batches, and caller assignment."""

from collections.abc import Sequence
from datetime import timedelta
import hashlib
import hmac
from pathlib import Path
import secrets

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import Count, Q
from django.utils import timezone
from rest_framework.exceptions import ValidationError

from apps.accounts.models import User
from apps.leads.imports import normalize_phone, staged_data_digest
from apps.leads.models import (
    Lead,
    LeadAssignmentHistory,
    LeadImportBatch,
    StagedLeadImport,
)
from apps.leads.services import (
    set_lead_assignment,
    validate_assignment_actor,
    validate_assignment_target,
)

_UNSET = object()


def sanitize_original_filename(filename: str | None) -> str:
    """Return a clean basename safe for display and storage."""
    if not filename:
        return ""
    base = Path(str(filename).replace("\\", "/")).name.strip()
    return base[:255]


def derive_batch_name(batch_name: str | None, filename: str | None = None) -> str:
    """Resolve a human-readable batch name from explicit input or uploaded filename."""
    cleaned = (batch_name or "").strip()
    if cleaned:
        return cleaned[:200]
    safe_file = sanitize_original_filename(filename)
    if safe_file:
        stem = Path(safe_file).stem.strip()
        if stem:
            return stem[:200]
    stamp = timezone.localtime().strftime("%Y-%m-%d %H:%M")
    return f"Lead Batch {stamp}"


def _normalize_caller_id_list(caller_ids: Sequence[int] | None) -> list[int]:
    if not caller_ids:
        return []
    deduped: list[int] = []
    seen: set[int] = set()
    for raw in caller_ids:
        try:
            cid = int(raw)
        except (TypeError, ValueError):
            raise ValidationError(
                {"caller_ids": "All selected callers must be valid user IDs."}
            ) from None
        if cid < 1:
            raise ValidationError(
                {"caller_ids": "All selected callers must be valid user IDs."}
            )
        if cid not in seen:
            seen.add(cid)
            deduped.append(cid)
    return deduped


def resolve_and_validate_callers(
    caller_ids: Sequence[int] | None,
    *,
    lock: bool = False,
) -> list[User]:
    """Return active, non-superuser callers in the requested order, raising 400 on any invalid ID."""
    normalized_ids = _normalize_caller_id_list(caller_ids)
    if not normalized_ids:
        return []

    user_model = get_user_model()
    qs = user_model._default_manager.filter(
        pk__in=normalized_ids,
        role__in=User.CALLER_ROLES,
        is_active=True,
        is_superuser=False,
    )
    if lock:
        qs = qs.select_for_update().order_by("pk")
    users_by_id = {u.pk: u for u in qs}
    missing = [cid for cid in normalized_ids if cid not in users_by_id]
    if missing:
        raise ValidationError(
            {
                "caller_ids": (
                    f"Selected caller IDs are inactive or ineligible for lead assignment: {missing}."
                )
            }
        )
    return [users_by_id[cid] for cid in normalized_ids]


def compute_caller_split_preview(
    importable_count: int,
    callers: Sequence[User],
) -> list[dict]:
    """Compute exact round-robin per-caller lead counts for UI preview and summaries."""
    total = max(0, int(importable_count or 0))
    caller_list = list(callers)
    if not caller_list:
        return []
    n = len(caller_list)
    base, remainder = divmod(total, n)
    rows = []
    for idx, caller in enumerate(caller_list):
        count = base + (1 if idx < remainder else 0)
        rows.append(
            {
                "caller_id": caller.pk,
                "username": caller.username,
                "full_name": (caller.get_full_name() or "").strip() or caller.username,
                "role": caller.role,
                "designation": (caller.designation or "").strip(),
                "assigned_count": count,
            }
        )
    return rows


def cleanup_expired_imports(now=None):
    """Discard expired staged PII; no filesystem paths are used by this workflow."""
    now = now or timezone.now()
    return StagedLeadImport.objects.filter(
        expires_at__lte=now, state=StagedLeadImport.State.STAGED
    ).update(staged_rows=[], preview_rows=[], state=StagedLeadImport.State.EXPIRED)


def create_staged_import(
    *,
    owner,
    preview,
    duplicate_policy,
    original_filename: str = "",
    batch_name: str = "",
    caller_ids: Sequence[int] | None = None,
):
    validated_callers = resolve_and_validate_callers(caller_ids, lock=False)
    safe_filename = sanitize_original_filename(original_filename)
    resolved_batch_name = derive_batch_name(batch_name, safe_filename)

    token = secrets.token_urlsafe(32)
    rows = preview["rows"]
    file_hash = preview["file_sha256"]
    preview_rows = preview["row_results"]
    digest = staged_data_digest(file_hash, duplicate_policy, owner.pk, rows, preview_rows)
    expires_at = timezone.now() + timedelta(seconds=settings.LEAD_IMPORT_STAGING_TTL_SECONDS)
    staged = StagedLeadImport.objects.create(
        uploaded_by=owner,
        file_sha256=file_hash,
        data_sha256=digest,
        commit_token_sha256=hashlib.sha256(token.encode("utf-8")).hexdigest(),
        duplicate_policy=duplicate_policy,
        batch_name=resolved_batch_name,
        original_filename=safe_filename,
        selected_caller_ids=[c.pk for c in validated_callers],
        staged_rows=rows,
        preview_summary=preview["summary"],
        preview_rows=preview_rows,
        expires_at=expires_at,
    )
    return staged, token


def _stored_token_matches(staged, token):
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
    return hmac.compare_digest(staged.commit_token_sha256, digest)


def commit_staged_import(
    *,
    staged_id,
    token,
    owner,
    caller_ids=_UNSET,
    batch_name: str | None = None,
    include_batch_details: bool = False,
):
    """Claim durably, then insert all leads + batch + assignment history in a separate atomic transaction.

    A process crash after claiming leaves PROCESSING permanently unusable until
    the recovery command marks it FAILED. The claim and Lead inserts are
    intentionally separate transactions, not one atomic transaction.
    """
    explicit_callers_passed = caller_ids is not _UNSET
    explicit_batch_name_passed = batch_name is not None and bool(batch_name.strip())
    if explicit_callers_passed:
        # Validate caller IDs upfront before claiming PROCESSING so an invalid
        # caller choice does not consume or destroy the staged import.
        resolved_caller_ids_override = [
            c.pk for c in resolve_and_validate_callers(caller_ids, lock=False)
        ]
    else:
        resolved_caller_ids_override = None

    claim_error = None
    effective_caller_ids: list[int] = []
    effective_batch_name: str = ""
    had_preset_callers = False

    with transaction.atomic():
        try:
            staged = StagedLeadImport.objects.select_for_update().get(pk=staged_id)
        except StagedLeadImport.DoesNotExist:
            raise ValidationError({"staged_import_id": "Staged import not found."})

        if staged.uploaded_by_id != owner.pk or not _stored_token_matches(staged, token):
            raise ValidationError({"staged_import_id": "Staged import not found."})
        if staged.state != StagedLeadImport.State.STAGED:
            raise ValidationError({"staged_import_id": "This staged import is no longer available."})
        if staged.expires_at <= timezone.now():
            staged.state = StagedLeadImport.State.EXPIRED
            staged.staged_rows = []
            staged.preview_rows = []
            staged.save(update_fields=["state", "staged_rows", "preview_rows"])
            claim_error = "The staged import has expired. Upload the file again."
        elif staged.data_sha256 != staged_data_digest(
            staged.file_sha256,
            staged.duplicate_policy,
            staged.uploaded_by_id,
            staged.staged_rows,
            staged.preview_rows,
        ):
            staged.state = StagedLeadImport.State.FAILED
            staged.staged_rows = []
            staged.preview_rows = []
            staged.save(update_fields=["state", "staged_rows", "preview_rows"])
            claim_error = "The staged import failed integrity validation. Upload the file again."
        else:
            had_preset_callers = bool(staged.selected_caller_ids)
            effective_caller_ids = (
                resolved_caller_ids_override
                if resolved_caller_ids_override is not None
                else _normalize_caller_id_list(staged.selected_caller_ids)
            )
            # Re-verify pre-selected callers are still active before consuming the stage
            if effective_caller_ids:
                resolve_and_validate_callers(effective_caller_ids, lock=False)

            effective_batch_name = derive_batch_name(
                batch_name if explicit_batch_name_passed else staged.batch_name,
                staged.original_filename,
            )
            staged.batch_name = effective_batch_name
            staged.selected_caller_ids = effective_caller_ids
            staged.state = StagedLeadImport.State.PROCESSING
            staged.processing_started_at = timezone.now()
            staged.save(
                update_fields=[
                    "batch_name",
                    "selected_caller_ids",
                    "state",
                    "processing_started_at",
                ]
            )

    # Returning from the first atomic block durably commits PROCESSING before
    # any Lead insertion transaction begins.
    if claim_error:
        raise ValidationError({"detail": claim_error})

    return_extended = bool(
        include_batch_details
        or explicit_callers_passed
        or explicit_batch_name_passed
        or had_preset_callers
    )

    try:
        with transaction.atomic():
            staged = StagedLeadImport.objects.select_for_update().get(pk=staged_id)
            if (
                staged.uploaded_by_id != owner.pk
                or not _stored_token_matches(staged, token)
                or staged.state != StagedLeadImport.State.PROCESSING
            ):
                raise ValidationError({"staged_import_id": "This staged import is no longer available."})
            if staged.data_sha256 != staged_data_digest(
                staged.file_sha256,
                staged.duplicate_policy,
                staged.uploaded_by_id,
                staged.staged_rows,
                staged.preview_rows,
            ):
                staged.state = StagedLeadImport.State.FAILED
                staged.staged_rows = []
                staged.preview_rows = []
                staged.save(update_fields=["state", "staged_rows", "preview_rows"])
                response_data = None
            else:
                response_data = _insert_staged_leads(staged, owner)
                if return_extended:
                    batch = LeadImportBatch.objects.filter(staged_import=staged).first()
                    if batch is not None:
                        response_data = {
                            **response_data,
                            "batch_id": batch.pk,
                            "batch_name": batch.name,
                            "original_filename": batch.original_filename,
                            "distribution_mode": batch.distribution_mode,
                            "assigned_count": sum(
                                int(item.get("assigned_count", 0))
                                for item in (batch.assignment_summary or [])
                            ),
                            "assignment_summary": batch.assignment_summary or [],
                            "total_rows": batch.total_rows,
                        }
                staged.state = StagedLeadImport.State.COMMITTED
                staged.committed_at = timezone.now()
                staged.commit_result = response_data
                staged.staged_rows = []
                staged.preview_rows = []
                staged.save(
                    update_fields=[
                        "state", "committed_at", "commit_result", "staged_rows", "preview_rows"
                    ]
                )
    except ValidationError:
        _fail_processing_stage(staged_id, owner.pk)
        raise
    except Exception:
        # If insertion rolls back or this update itself fails, PROCESSING still
        # prevents token reuse; recovery later consumes abandoned claims.
        _fail_processing_stage(staged_id, owner.pk)
        raise ValidationError({"detail": "Import failed; no leads were created."}) from None

    if response_data is None:
        raise ValidationError({"detail": "The staged import failed integrity validation."})
    return response_data


def _insert_staged_leads(staged, owner):
    current_actor = validate_assignment_actor(owner, lock=True)
    callers = resolve_and_validate_callers(staged.selected_caller_ids, lock=True)

    if len(callers) == 0:
        distribution_mode = LeadImportBatch.DistributionMode.UNASSIGNED
    elif len(callers) == 1:
        distribution_mode = LeadImportBatch.DistributionMode.SINGLE
    else:
        distribution_mode = LeadImportBatch.DistributionMode.ROUND_ROBIN

    existing = set()
    candidate_phones = {normalize_phone(row["data"]["phone"]) for row in staged.staged_rows}
    if candidate_phones and staged.duplicate_policy == StagedLeadImport.DuplicatePolicy.SKIP:
        for lead in Lead.objects.only("phone").iterator(chunk_size=1000):
            normalized = normalize_phone(lead.phone)
            if normalized in candidate_phones:
                existing.add(normalized)

    resolved_name = derive_batch_name(staged.batch_name, staged.original_filename)
    failed_rows_list = [
        {"row_number": row["row_number"], "errors": row["errors"]}
        for row in staged.preview_rows
        if row["outcome"] == "invalid"
    ]
    total_rows = int((staged.preview_summary or {}).get("total") or len(staged.preview_rows) or len(staged.staged_rows))

    batch = LeadImportBatch.objects.create(
        name=resolved_name,
        original_filename=staged.original_filename or "",
        staged_import=staged,
        uploaded_by=current_actor,
        duplicate_policy=staged.duplicate_policy,
        distribution_mode=distribution_mode,
        total_rows=total_rows,
        created_count=0,
        skipped_count=0,
        failed_count=len(failed_rows_list),
        assignment_summary=[],
    )

    seen = set()
    to_create: list[Lead] = []
    skipped_rows: list[int] = []
    assigned_counts: dict[int, int] = {c.pk: 0 for c in callers}

    for row in staged.staged_rows:
        data = row["data"]
        normalized = normalize_phone(data["phone"])
        duplicate = normalized in existing or normalized in seen
        seen.add(normalized)
        if duplicate and staged.duplicate_policy == StagedLeadImport.DuplicatePolicy.SKIP:
            skipped_rows.append(row["row_number"])
            continue
        target_caller = callers[len(to_create) % len(callers)] if callers else None
        if target_caller is not None:
            assigned_counts[target_caller.pk] += 1
        lead = Lead(
            **data,
            created_by=current_actor,
            assigned_to=target_caller,
            import_batch=batch,
        )
        lead.full_clean()
        to_create.append(lead)

    created_leads = Lead.objects.bulk_create(to_create, batch_size=500)

    if callers and created_leads:
        actor_username = current_actor.username
        actor_name = (current_actor.get_full_name() or "").strip() or actor_username
        reason = f"Assigned via import batch '{batch.name}'"
        history_rows = []
        for lead in created_leads:
            assignee = lead.assigned_to
            if assignee is None:
                continue
            assignee_name = (assignee.get_full_name() or "").strip() or assignee.username
            history_rows.append(
                LeadAssignmentHistory(
                    lead=lead,
                    previous_employee=None,
                    previous_employee_username=None,
                    previous_employee_name=None,
                    new_employee=assignee,
                    new_employee_username=assignee.username,
                    new_employee_name=assignee_name,
                    changed_by=current_actor,
                    changed_by_username=actor_username,
                    changed_by_name=actor_name,
                    reason=reason,
                )
            )
        if history_rows:
            LeadAssignmentHistory.objects.bulk_create(history_rows, batch_size=500)

    assignment_summary = [
        {
            "caller_id": c.pk,
            "username": c.username,
            "full_name": (c.get_full_name() or "").strip() or c.username,
            "role": c.role,
            "assigned_count": assigned_counts.get(c.pk, 0),
        }
        for c in callers
    ]
    batch.created_count = len(created_leads)
    batch.skipped_count = len(skipped_rows)
    batch.failed_count = len(failed_rows_list)
    batch.assignment_summary = assignment_summary
    batch.save(
        update_fields=[
            "created_count",
            "skipped_count",
            "failed_count",
            "assignment_summary",
        ]
    )

    return {
        "created": len(created_leads),
        "skipped": len(skipped_rows),
        "failed": len(failed_rows_list),
        "skipped_rows": skipped_rows,
        "failed_rows": failed_rows_list,
    }


@transaction.atomic
def assign_import_batch_leads(
    *,
    batch_id: int,
    actor: User,
    caller_ids: Sequence[int] | None,
    scope: str = "unassigned",
    reason: str = "",
) -> dict:
    """Assign or evenly redistribute leads within a committed LeadImportBatch across selected callers."""
    if scope not in {"unassigned", "all_active"}:
        raise ValidationError({"scope": "Scope must be 'unassigned' or 'all_active'."})

    try:
        batch = LeadImportBatch.objects.select_for_update().get(pk=batch_id)
    except LeadImportBatch.DoesNotExist:
        raise ValidationError({"batch_id": "Import batch not found."}) from None

    current_actor = validate_assignment_actor(actor, lock=True)
    callers = resolve_and_validate_callers(caller_ids, lock=True)

    if scope == "unassigned" and not callers:
        raise ValidationError(
            {"caller_ids": "Select at least one active caller to assign unassigned leads."}
        )

    leads_qs = Lead.objects.select_for_update().filter(
        import_batch=batch,
        is_archived=False,
    )
    if scope == "unassigned":
        leads_qs = leads_qs.filter(assigned_to__isnull=True)
    leads = list(leads_qs.order_by("pk"))

    clean_reason = (reason or "").strip() or (
        f"Batch '{batch.name}' distribution"
        if callers
        else f"Unassigned via batch '{batch.name}'"
    )

    changed = 0
    unchanged = 0
    for idx, lead in enumerate(leads):
        target = callers[idx % len(callers)] if callers else None
        if target is not None:
            target = validate_assignment_target(target, lock=False)
        _, did_change = set_lead_assignment(lead, target, current_actor, clean_reason)
        if did_change:
            changed += 1
        else:
            unchanged += 1

    # Recompute live assignment summary for the batch from current active leads
    live_rows = (
        Lead.objects.filter(import_batch=batch, is_archived=False, assigned_to__isnull=False)
        .values(
            "assigned_to_id",
            "assigned_to__username",
            "assigned_to__first_name",
            "assigned_to__last_name",
            "assigned_to__role",
        )
        .annotate(assigned_count=Count("id"))
        .order_by("-assigned_count", "assigned_to__username")
    )
    live_summary = []
    for row in live_rows:
        full_name = f"{row['assigned_to__first_name'] or ''} {row['assigned_to__last_name'] or ''}".strip()
        live_summary.append(
            {
                "caller_id": row["assigned_to_id"],
                "username": row["assigned_to__username"],
                "full_name": full_name or row["assigned_to__username"],
                "role": row["assigned_to__role"],
                "assigned_count": int(row["assigned_count"] or 0),
            }
        )

    if len(live_summary) == 0:
        batch.distribution_mode = LeadImportBatch.DistributionMode.UNASSIGNED
    elif len(live_summary) == 1:
        batch.distribution_mode = LeadImportBatch.DistributionMode.SINGLE
    else:
        batch.distribution_mode = LeadImportBatch.DistributionMode.ROUND_ROBIN
    batch.assignment_summary = live_summary
    batch.save(update_fields=["distribution_mode", "assignment_summary"])

    return {
        "batch": batch,
        "targeted": len(leads),
        "changed": changed,
        "unchanged": unchanged,
        "assignment_summary": live_summary,
    }


def _fail_processing_stage(staged_id, owner_id):
    with transaction.atomic():
        try:
            staged = StagedLeadImport.objects.select_for_update().get(
                pk=staged_id, uploaded_by_id=owner_id
            )
        except StagedLeadImport.DoesNotExist:
            return
        if staged.state == StagedLeadImport.State.PROCESSING:
            staged.state = StagedLeadImport.State.FAILED
            staged.staged_rows = []
            staged.preview_rows = []
            staged.save(update_fields=["state", "staged_rows", "preview_rows"])


def recover_abandoned_imports(now=None):
    """Fail old PROCESSING claims; skip active transactions holding row locks."""
    now = now or timezone.now()
    cutoff = now - timedelta(seconds=settings.LEAD_IMPORT_PROCESSING_RECOVERY_SECONDS)
    recovered = 0
    with transaction.atomic():
        stages = list(
            StagedLeadImport.objects.select_for_update(skip_locked=True)
            .filter(
                state=StagedLeadImport.State.PROCESSING,
            )
            .filter(
                Q(processing_started_at__lte=cutoff)
                | Q(processing_started_at__isnull=True)
            )
            .order_by("pk")
        )
        for staged in stages:
            staged.state = StagedLeadImport.State.FAILED
            staged.staged_rows = []
            staged.preview_rows = []
        if stages:
            StagedLeadImport.objects.bulk_update(
                stages, ["state", "staged_rows", "preview_rows"], batch_size=500
            )
            recovered = len(stages)
    return recovered


def cancel_staged_import(*, staged_id, owner):
    with transaction.atomic():
        try:
            staged = StagedLeadImport.objects.select_for_update().get(
                pk=staged_id, uploaded_by=owner
            )
        except StagedLeadImport.DoesNotExist:
            raise ValidationError({"staged_import_id": "Staged import not found."})
        if staged.state != StagedLeadImport.State.STAGED:
            raise ValidationError({"staged_import_id": "This staged import is no longer available."})
        staged.state = StagedLeadImport.State.CANCELLED
        staged.staged_rows = []
        staged.preview_rows = []
        staged.save(update_fields=["state", "staged_rows", "preview_rows"])
