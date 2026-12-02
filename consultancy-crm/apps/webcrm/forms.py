"""Forms for the IQRA TCS Admin Web CRM interface."""

from django import forms

from apps.accounts.models import User
from apps.leads.models import Lead, StagedLeadImport


class AdminWebLoginForm(forms.Form):
    """Validate admin web login credentials without leaking account existence."""

    GENERIC_AUTH_ERROR = "Invalid administrator username or password."

    username = forms.CharField(
        max_length=150,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "placeholder": "Enter admin username",
                "autocomplete": "username",
                "autofocus": True,
            }
        ),
    )
    password = forms.CharField(
        strip=False,
        widget=forms.PasswordInput(
            attrs={
                "class": "form-control",
                "placeholder": "Enter password",
                "autocomplete": "current-password",
            }
        ),
    )

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.authenticated_user = None

    def clean(self):
        cleaned_data = super().clean()
        username = (cleaned_data.get("username") or "").strip()
        password = cleaned_data.get("password") or ""
        if not username or not password:
            return cleaned_data

        try:
            user = User.objects.get(username__iexact=username)
        except User.DoesNotExist:
            # Perform equivalent password-hashing work to mitigate username timing side-channels
            User().set_password(password)
            raise forms.ValidationError(self.GENERIC_AUTH_ERROR) from None

        if not user.check_password(password):
            raise forms.ValidationError(self.GENERIC_AUTH_ERROR)

        if not user.is_active or not user.is_admin:
            raise forms.ValidationError(self.GENERIC_AUTH_ERROR)

        self.authenticated_user = user
        return cleaned_data


class LeadForm(forms.Form):
    """Form for creating and editing leads via AdminLeadSerializer."""

    name = forms.CharField(
        max_length=200,
        widget=forms.TextInput(attrs={"class": "form-control"}),
    )
    phone = forms.CharField(
        max_length=32,
        widget=forms.TextInput(attrs={"class": "form-control"}),
    )
    alternate_phone = forms.CharField(
        max_length=32,
        required=False,
        widget=forms.TextInput(attrs={"class": "form-control"}),
    )
    email = forms.EmailField(
        max_length=254,
        required=False,
        widget=forms.EmailInput(attrs={"class": "form-control"}),
    )
    course_interest = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(attrs={"class": "form-control"}),
    )
    enquiry_details = forms.CharField(
        required=False,
        widget=forms.Textarea(attrs={"class": "form-control", "rows": 3}),
    )
    status = forms.ChoiceField(
        choices=Lead.Status.choices,
        initial=Lead.Status.NEW,
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    assigned_to = forms.ModelChoiceField(
        queryset=User.objects.none(),
        required=False,
        empty_label="— Unassigned —",
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    assignment_reason = forms.CharField(
        max_length=1000,
        required=False,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "placeholder": "Optional reason when changing assignment",
            }
        ),
    )
    internal_notes = forms.CharField(
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 3,
                "placeholder": "Admin-only internal notes (never visible to employees)",
            }
        ),
    )
    is_archived = forms.BooleanField(
        required=False,
        widget=forms.CheckboxInput(attrs={"class": "form-check-input"}),
    )

    def __init__(self, *args, is_edit: bool = False, **kwargs):
        super().__init__(*args, **kwargs)
        if is_edit:
            self.fields.pop("assigned_to", None)
            self.fields.pop("assignment_reason", None)
        else:
            self.fields["assigned_to"].queryset = User.objects.filter(
                role=User.Role.EMPLOYEE,
                is_active=True,
                is_superuser=False,
            ).order_by("username")


class LeadImportUploadForm(forms.Form):
    """Upload form for staged CSV/XLSX lead import preview."""

    file = forms.FileField(
        widget=forms.ClearableFileInput(
            attrs={"class": "form-control", "accept": ".csv,.xlsx"}
        )
    )
    duplicate_policy = forms.ChoiceField(
        choices=StagedLeadImport.DuplicatePolicy.choices,
        initial=StagedLeadImport.DuplicatePolicy.SKIP,
        widget=forms.Select(attrs={"class": "form-select"}),
    )


class AppReleaseUploadForm(forms.Form):
    """Upload form for publishing a signed Android Caller App APK release."""

    apk_file = forms.FileField(
        widget=forms.ClearableFileInput(
            attrs={"class": "form-control", "accept": ".apk,application/vnd.android.package-archive"}
        )
    )
    minimum_version_code = forms.IntegerField(
        min_value=1,
        required=False,
        initial=1,
        widget=forms.NumberInput(
            attrs={
                "class": "form-control",
                "min": "1",
                "placeholder": "1",
            }
        ),
    )
    mandatory = forms.BooleanField(
        required=False,
        widget=forms.CheckboxInput(attrs={"class": "form-check-input"}),
    )
    publish_now = forms.BooleanField(
        required=False,
        initial=True,
        widget=forms.CheckboxInput(attrs={"class": "form-check-input"}),
    )
    release_notes = forms.CharField(
        required=False,
        max_length=10000,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 4,
                "placeholder": "One highlight per line (shown inside the app's Update screen)",
            }
        ),
    )


class AdmissionForm(forms.Form):
    """Form for recording and editing student admissions with caller incentive payouts."""

    source_type = forms.ChoiceField(
        choices=[],
        initial="LEAD",
        widget=forms.RadioSelect(attrs={"class": "form-check-input"}),
    )
    lead = forms.ModelChoiceField(
        queryset=Lead.objects.none(),
        required=False,
        empty_label="— Select an existing CRM lead —",
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    caller = forms.ModelChoiceField(
        queryset=User.objects.none(),
        required=True,
        empty_label="— Select credited caller (employee) —",
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    caller_amount = forms.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=0,
        widget=forms.NumberInput(
            attrs={
                "class": "form-control",
                "step": "0.01",
                "min": "0",
                "placeholder": "e.g. 2500.00",
            }
        ),
    )
    student_name = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "Student full name"}
        ),
    )
    student_phone = forms.CharField(
        max_length=32,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "+91 98765 43210"}
        ),
    )
    student_email = forms.EmailField(
        max_length=254,
        required=False,
        widget=forms.EmailInput(
            attrs={"class": "form-control", "placeholder": "student@example.com"}
        ),
    )
    course_name = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "e.g. MBBS, B.Tech CSE, MBA"}
        ),
    )
    institute_name = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "College or University name (optional)"}
        ),
    )
    admission_date = forms.DateField(
        required=True,
        widget=forms.DateInput(attrs={"class": "form-control", "type": "date"}),
    )
    student_fee = forms.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=0,
        required=False,
        widget=forms.NumberInput(
            attrs={
                "class": "form-control",
                "step": "0.01",
                "min": "0",
                "placeholder": "Optional student tuition / admission fee (₹)",
            }
        ),
    )
    mark_as_paid = forms.BooleanField(
        required=False,
        widget=forms.CheckboxInput(attrs={"class": "form-check-input"}),
    )
    payout_reference = forms.CharField(
        max_length=120,
        required=False,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "placeholder": "Optional UPI / UTR / Voucher reference when marked paid",
            }
        ),
    )
    notes = forms.CharField(
        max_length=2000,
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 3,
                "placeholder": "Visible to the credited caller (e.g. course batch, congratulations, payout remark)",
            }
        ),
    )
    admin_notes = forms.CharField(
        max_length=2000,
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 3,
                "placeholder": "Admin-only internal notes (never visible to callers)",
            }
        ),
    )

    def __init__(
        self,
        *args,
        is_edit: bool = False,
        payout_locked: bool = False,
        eligible_leads=None,
        **kwargs,
    ):
        from apps.admissions.models import Admission

        super().__init__(*args, **kwargs)
        self.fields["source_type"].choices = Admission.SourceType.choices
        self.fields["caller"].queryset = User.objects.filter(
            role=User.Role.EMPLOYEE,
            is_active=True,
            is_superuser=False,
        ).order_by("first_name", "last_name", "username")
        self.fields["caller"].label_from_instance = (
            lambda u: f"{(u.get_full_name() or '').strip() or u.username} (@{u.username})"
        )

        if is_edit:
            self.fields.pop("source_type", None)
            self.fields.pop("lead", None)
            self.fields.pop("mark_as_paid", None)
            self.fields.pop("payout_reference", None)
            self.fields["student_name"].required = True
            self.fields["student_phone"].required = True
            self.fields["course_name"].required = True
            if payout_locked:
                self.fields["caller"].disabled = True
                self.fields["caller_amount"].disabled = True
        else:
            if eligible_leads is not None:
                self.fields["lead"].queryset = eligible_leads
            else:
                admitted_lead_ids = Admission.objects.filter(
                    lead__isnull=False,
                    status=Admission.Status.CONFIRMED,
                ).values_list("lead_id", flat=True)
                self.fields["lead"].queryset = (
                    Lead.objects.filter(is_archived=False)
                    .exclude(pk__in=admitted_lead_ids)
                    .select_related("assigned_to")
                    .order_by("-updated_at", "-id")
                )
            self.fields["lead"].label_from_instance = (
                lambda lead: f"#{lead.id} — {lead.name} ({lead.phone})"
                + (f" · {lead.course_interest}" if lead.course_interest else "")
            )
