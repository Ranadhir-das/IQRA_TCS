"""Forms for the IQRA TCS Admin Web CRM interface."""

from django import forms
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError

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

        if not user.is_active or not user.can_access_webcrm:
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
    father_name = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "Father's full name"}
        ),
    )
    mother_name = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "Mother's full name"}
        ),
    )
    gender = forms.ChoiceField(
        choices=[
            ("", "— Select gender —"),
            ("Male", "Male"),
            ("Female", "Female"),
            ("Other", "Other"),
        ],
        required=False,
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    school = forms.CharField(
        max_length=250,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "School / Higher Secondary institution"}
        ),
    )
    stream_12th = forms.CharField(
        max_length=120,
        required=False,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "list": "stream-12th-options",
                "placeholder": "e.g. Science (PCB), Science (PCM), Commerce, Arts",
            }
        ),
    )
    subjects_12th = forms.CharField(
        max_length=300,
        required=False,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "placeholder": "e.g. Physics, Chemistry, Biology, English",
            }
        ),
    )
    course_interest = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(attrs={"class": "form-control"}),
    )
    address = forms.CharField(
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 2,
                "placeholder": "Full residential address, city, state, PIN",
            }
        ),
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
        initial_gender = (self.initial.get("gender") or "").strip()
        if initial_gender and initial_gender not in {v for v, _ in self.fields["gender"].choices}:
            self.fields["gender"].choices = [
                *self.fields["gender"].choices,
                (initial_gender, initial_gender),
            ]
        if is_edit:
            self.fields.pop("assigned_to", None)
            self.fields.pop("assignment_reason", None)
        else:
            self.fields["assigned_to"].queryset = User.objects.filter(
                role__in=User.CALLER_ROLES,
                is_active=True,
                is_superuser=False,
            ).order_by("role", "username")
            self.fields["assigned_to"].label_from_instance = (
                lambda u: f"{(u.get_full_name() or '').strip() or u.username} (@{u.username})"
                + (" [Manager]" if u.is_manager else "")
            )


class LeadImportUploadForm(forms.Form):
    """Upload form for staged CSV/XLSX batch lead import preview."""

    batch_name = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "placeholder": "e.g. WBHS Science Dec 2026 (optional — auto-fills from file name)",
            }
        ),
    )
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
            role__in=User.CALLER_ROLES,
            is_active=True,
            is_superuser=False,
        ).order_by("first_name", "last_name", "username")
        self.fields["caller"].label_from_instance = (
            lambda u: f"{(u.get_full_name() or '').strip() or u.username} (@{u.username})"
            + (" [Manager]" if u.is_manager else "")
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


class EmployeeRewardForm(forms.Form):
    """Form for administrators to award stars and/or points to an active employee."""

    employee = forms.ModelChoiceField(
        queryset=User.objects.none(),
        required=True,
        empty_label="— Select calling employee —",
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    stars = forms.IntegerField(
        required=False,
        initial=0,
        min_value=-100,
        max_value=100,
        widget=forms.NumberInput(
            attrs={
                "class": "form-control",
                "min": "-100",
                "max": "100",
                "step": "1",
                "placeholder": "e.g. 1, 3, or 5",
            }
        ),
    )
    points = forms.IntegerField(
        required=False,
        initial=0,
        min_value=-100000,
        max_value=100000,
        widget=forms.NumberInput(
            attrs={
                "class": "form-control",
                "min": "-100000",
                "max": "100000",
                "step": "1",
                "placeholder": "e.g. 50, 100, or 500",
            }
        ),
    )
    category = forms.ChoiceField(
        choices=[],
        required=False,
        initial="PERFORMANCE",
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    title = forms.CharField(
        max_length=120,
        required=False,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "placeholder": "e.g. Star Performer of the Week (optional)",
            }
        ),
    )
    reason = forms.CharField(
        max_length=2000,
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 2,
                "placeholder": "Appreciation message shown on the employee's profile",
            }
        ),
    )
    admin_notes = forms.CharField(
        max_length=2000,
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 2,
                "placeholder": "Optional internal admin notes (never shown to employees)",
            }
        ),
    )

    def __init__(self, *args, **kwargs):
        from apps.recognition.models import EmployeeReward

        super().__init__(*args, **kwargs)
        self.fields["category"].choices = EmployeeReward.Category.choices
        self.fields["employee"].queryset = User.objects.filter(
            role__in=User.CALLER_ROLES,
            is_active=True,
            is_superuser=False,
        ).order_by("first_name", "last_name", "username")
        self.fields["employee"].label_from_instance = (
            lambda u: f"{(u.get_full_name() or '').strip() or u.username} (@{u.username})"
            + (" [Manager]" if u.is_manager else "")
        )

    def clean(self):
        cleaned = super().clean()
        stars = cleaned.get("stars") or 0
        points = cleaned.get("points") or 0
        cleaned["stars"] = stars
        cleaned["points"] = points
        if stars == 0 and points == 0:
            raise forms.ValidationError(
                "Enter at least 1 star or non-zero points to award."
            )
        return cleaned


class ManagerCreateForm(forms.Form):
    """Form for administrators to provision a new non-superuser MANAGER account."""

    username = forms.CharField(
        max_length=150,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "e.g. manager.arjun"}
        ),
    )
    first_name = forms.CharField(
        max_length=150,
        required=False,
        widget=forms.TextInput(attrs={"class": "form-control"}),
    )
    last_name = forms.CharField(
        max_length=150,
        required=False,
        widget=forms.TextInput(attrs={"class": "form-control"}),
    )
    email = forms.EmailField(
        max_length=254,
        required=False,
        widget=forms.EmailInput(
            attrs={"class": "form-control", "placeholder": "name@iqracentral.com"}
        ),
    )
    phone = forms.CharField(
        max_length=20,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control font-monospace", "placeholder": "+91..."}
        ),
    )
    designation = forms.CharField(
        max_length=100,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "Team Lead / Calling Manager"}
        ),
    )
    password = forms.CharField(
        min_length=8,
        strip=False,
        widget=forms.PasswordInput(
            attrs={"class": "form-control", "autocomplete": "new-password"}
        ),
    )

    def clean_username(self) -> str:
        username = (self.cleaned_data.get("username") or "").strip()
        if not username:
            raise forms.ValidationError("Username is required.")
        if User.objects.filter(username__iexact=username).exists():
            raise forms.ValidationError("A user with this username already exists.")
        return username

    def clean_email(self) -> str:
        email = (self.cleaned_data.get("email") or "").strip()
        if email and User.objects.filter(email__iexact=email).exists():
            raise forms.ValidationError("A user with this email already exists.")
        return email

    def clean_password(self) -> str:
        password = self.cleaned_data.get("password") or ""
        try:
            validate_password(password)
        except DjangoValidationError as exc:
            raise forms.ValidationError(list(exc.messages)) from None
        return password


class ManagerUpdateForm(forms.Form):
    """Form for administrators to update a MANAGER account's profile fields."""

    first_name = forms.CharField(max_length=150, required=False)
    last_name = forms.CharField(max_length=150, required=False)
    email = forms.EmailField(max_length=254, required=False)
    phone = forms.CharField(max_length=20, required=False)
    designation = forms.CharField(max_length=100, required=False)

    def __init__(self, *args, instance: User, **kwargs):
        self.instance = instance
        super().__init__(*args, **kwargs)

    def clean_email(self) -> str:
        email = (self.cleaned_data.get("email") or "").strip()
        if (
            email
            and User.objects.filter(email__iexact=email)
            .exclude(pk=self.instance.pk)
            .exists()
        ):
            raise forms.ValidationError("A user with this email already exists.")
        return email


class InstituteForm(forms.Form):
    """Form for creating and editing partner Institutes."""

    name = forms.CharField(
        max_length=200,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "e.g. IQRA Institute of Technology"}
        ),
    )
    code = forms.CharField(
        max_length=50,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control font-monospace", "placeholder": "e.g. IQRA-TECH"}
        ),
    )
    location = forms.CharField(
        max_length=200,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "e.g. Kolkata, West Bengal"}
        ),
    )
    description = forms.CharField(
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 3,
                "placeholder": "Optional institute overview, campus highlights, or hostel info",
            }
        ),
    )
    display_order = forms.IntegerField(
        min_value=0,
        required=False,
        initial=0,
        widget=forms.NumberInput(attrs={"class": "form-control", "min": "0"}),
    )
    is_active = forms.BooleanField(
        required=False,
        initial=True,
        widget=forms.CheckboxInput(attrs={"class": "form-check-input"}),
    )

    def __init__(self, *args, instance=None, **kwargs):
        self.instance = instance
        super().__init__(*args, **kwargs)

    def clean_name(self) -> str:
        from apps.institutes.models import Institute

        cleaned = (self.cleaned_data.get("name") or "").strip()
        if not cleaned:
            raise forms.ValidationError("Institute name is required.")
        qs = Institute.objects.filter(name__iexact=cleaned)
        if self.instance is not None:
            qs = qs.exclude(pk=self.instance.pk)
        if qs.exists():
            raise forms.ValidationError("An institute with this name already exists.")
        return cleaned


class InstituteCourseForm(forms.Form):
    """Form for adding or editing a Course and its Fee Structure under an Institute."""

    name = forms.CharField(
        max_length=200,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "e.g. B.Tech Computer Science, B.Sc Nursing, BBA"}
        ),
    )
    stream = forms.CharField(
        max_length=80,
        required=False,
        widget=forms.TextInput(
            attrs={
                "class": "form-control",
                "list": "course-stream-suggestions",
                "placeholder": "e.g. Science (Pure Science), Science (Bioscience), Arts, Commerce, All",
            }
        ),
    )
    duration = forms.CharField(
        max_length=100,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "e.g. 4 Years / 8 Semesters"}
        ),
    )
    total_fee = forms.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=0,
        required=False,
        widget=forms.NumberInput(
            attrs={"class": "form-control", "step": "0.01", "min": "0", "placeholder": "e.g. 360000"}
        ),
    )
    tuition_fee = forms.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=0,
        required=False,
        widget=forms.NumberInput(
            attrs={"class": "form-control", "step": "0.01", "min": "0", "placeholder": "e.g. 320000"}
        ),
    )
    admission_fee = forms.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=0,
        required=False,
        widget=forms.NumberInput(
            attrs={"class": "form-control", "step": "0.01", "min": "0", "placeholder": "e.g. 25000"}
        ),
    )
    hostel_fee = forms.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=0,
        required=False,
        widget=forms.NumberInput(
            attrs={"class": "form-control", "step": "0.01", "min": "0", "placeholder": "e.g. 60000"}
        ),
    )
    other_fee = forms.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=0,
        required=False,
        widget=forms.NumberInput(
            attrs={"class": "form-control", "step": "0.01", "min": "0", "placeholder": "e.g. 15000"}
        ),
    )
    eligibility = forms.CharField(
        max_length=255,
        required=False,
        widget=forms.TextInput(
            attrs={"class": "form-control", "placeholder": "e.g. 12th PCM with min 50%"}
        ),
    )
    fee_structure_details = forms.CharField(
        required=False,
        widget=forms.Textarea(
            attrs={
                "class": "form-control",
                "rows": 3,
                "placeholder": "Semester-wise installments, scholarship rules, exam fees, remarks...",
            }
        ),
    )
    display_order = forms.IntegerField(
        min_value=0,
        required=False,
        initial=0,
        widget=forms.NumberInput(attrs={"class": "form-control", "min": "0"}),
    )
    is_active = forms.BooleanField(
        required=False,
        initial=True,
        widget=forms.CheckboxInput(attrs={"class": "form-check-input"}),
    )

    def __init__(self, *args, institute=None, instance=None, **kwargs):
        self.institute = institute
        self.instance = instance
        super().__init__(*args, **kwargs)

    def clean_name(self) -> str:
        from apps.institutes.models import InstituteCourse

        cleaned = (self.cleaned_data.get("name") or "").strip()
        if not cleaned:
            raise forms.ValidationError("Course name is required.")
        if self.institute is not None:
            qs = InstituteCourse.objects.filter(institute=self.institute, name__iexact=cleaned)
            if self.instance is not None:
                qs = qs.exclude(pk=self.instance.pk)
            if qs.exists():
                raise forms.ValidationError(
                    "This course already exists for the selected institute."
                )
        return cleaned


class InstituteFeeImportForm(forms.Form):
    """Upload CSV / XLSX fee structure spreadsheet for bulk institute & course upsert."""

    default_institute = forms.ModelChoiceField(
        queryset=None,
        required=False,
        empty_label="— Detect institute from spreadsheet column —",
        widget=forms.Select(attrs={"class": "form-select"}),
    )
    file = forms.FileField(
        widget=forms.ClearableFileInput(
            attrs={"class": "form-control", "accept": ".csv,.xlsx"}
        )
    )

    def __init__(self, *args, **kwargs):
        from apps.institutes.models import Institute

        super().__init__(*args, **kwargs)
        self.fields["default_institute"].queryset = Institute.objects.order_by(
            "display_order", "name"
        )
