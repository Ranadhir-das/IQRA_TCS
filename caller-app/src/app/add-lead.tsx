import React, { useState } from 'react';
import { router } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { KeyboardAwareContainer } from '../components/KeyboardAwareContainer.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { openNativeDialer } from '../services/dialer.ts';
import { createExternalLead } from '../services/leads.ts';
import { useResponsiveLayout } from '../utils/responsive.ts';

const GENDER_OPTIONS = ['Male', 'Female', 'Other'] as const;

export default function AddExternalLeadScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { horizontalPadding, contentMaxWidth } = useResponsiveLayout();

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [courseInterest, setCourseInterest] = useState('');
  const [alternatePhone, setAlternatePhone] = useState('');
  const [email, setEmail] = useState('');
  const [enquiryDetails, setEnquiryDetails] = useState('');

  // Optional extended academic & profile fields
  const [showMoreFields, setShowMoreFields] = useState(false);
  const [fatherName, setFatherName] = useState('');
  const [motherName, setMotherName] = useState('');
  const [gender, setGender] = useState('');
  const [school, setSchool] = useState('');
  const [stream12th, setStream12th] = useState('');
  const [subjects12th, setSubjects12th] = useState('');
  const [address, setAddress] = useState('');

  const [submittingMode, setSubmittingMode] = useState<'save' | 'call' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (callAfterSave: boolean) => {
    if (submittingMode !== null) return;

    const cleanName = name.trim();
    const cleanPhone = phone.trim();
    const digits = cleanPhone.replace(/\D/g, '');

    if (!cleanName) {
      setError('Please enter the student full name.');
      return;
    }
    if (digits.length < 6) {
      setError('Please enter a valid primary phone number (at least 6 digits).');
      return;
    }

    setError(null);
    setSubmittingMode(callAfterSave ? 'call' : 'save');
    try {
      const created = await createExternalLead({
        name: cleanName,
        phone: cleanPhone,
        alternate_phone: alternatePhone.trim(),
        email: email.trim(),
        course_interest: courseInterest.trim(),
        enquiry_details: enquiryDetails.trim(),
        father_name: fatherName.trim(),
        mother_name: motherName.trim(),
        gender: gender.trim(),
        school: school.trim(),
        stream_12th: stream12th.trim(),
        subjects_12th: subjects12th.trim(),
        address: address.trim(),
      });

      if (callAfterSave) {
        try {
          const dialRes = await openNativeDialer(created.phone);
          router.replace({
            pathname: '/log-call',
            params: {
              leadId: String(created.id),
              leadName: created.name,
              leadPhone: dialRes.normalizedPhone,
              dialerOpenedAt: dialRes.openedAtIso,
            },
          });
        } catch (dialErr) {
          Alert.alert(
            'External Lead Saved',
            dialErr instanceof Error
              ? `Lead saved, but dialer could not open: ${dialErr.message}`
              : 'External lead saved. Opening lead details.'
          );
          router.replace({
            pathname: '/lead-details',
            params: { id: String(created.id) },
          });
        }
        return;
      }

      router.replace({
        pathname: '/lead-details',
        params: { id: String(created.id) },
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not create external lead. Please try again.'
      );
    } finally {
      setSubmittingMode(null);
    }
  };

  const isBusy = submittingMode !== null;

  return (
    <SafeAreaView style={styles.safeArea}>
      <View
        style={[
          styles.headerBar,
          { paddingHorizontal: horizontalPadding },
        ]}
      >
        <AnimatedBackButton fallbackHref="/(tabs)/leads" />
        <View style={styles.headerTitleCol}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            Add External Lead
          </Text>
          <Text style={styles.headerSubtitle} numberOfLines={1}>
            Assigned directly to your calling queue
          </Text>
        </View>
        <View style={styles.headerSpacer} />
      </View>

      <KeyboardAwareContainer>
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingHorizontal: horizontalPadding },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View
            style={[
              styles.responsiveContainer,
              { maxWidth: contentMaxWidth },
            ]}
          >
            {/* External Lead Source Info Strip */}
            <View style={styles.sourceBanner}>
              <View style={styles.externalPill}>
                <View style={styles.externalDot} />
                <Text style={styles.externalPillText}>External Lead</Text>
              </View>
              <Text style={styles.sourceBannerText}>
                Leads you add here are tagged as External Lead in CRM and immediately ready to call &amp; record.
              </Text>
            </View>

            {error ? (
              <ErrorBanner message={error} onDismiss={() => setError(null)} />
            ) : null}

            {/* Primary Details Card */}
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Student Contact Details</Text>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>
                  Student Full Name <Text style={styles.requiredMark}>*</Text>
                </Text>
                <TextInput
                  value={name}
                  onChangeText={setName}
                  placeholder="e.g. Ayesha Rahman"
                  placeholderTextColor={colors.placeholder}
                  autoCapitalize="words"
                  editable={!isBusy}
                  style={styles.input}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>
                  Primary Phone Number <Text style={styles.requiredMark}>*</Text>
                </Text>
                <TextInput
                  value={phone}
                  onChangeText={setPhone}
                  placeholder="e.g. 9876543210"
                  placeholderTextColor={colors.placeholder}
                  keyboardType="phone-pad"
                  editable={!isBusy}
                  style={styles.input}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Course / Service Interest</Text>
                <TextInput
                  value={courseInterest}
                  onChangeText={setCourseInterest}
                  placeholder="e.g. MBBS, B.Tech, Nursing, MBA"
                  placeholderTextColor={colors.placeholder}
                  autoCapitalize="words"
                  editable={!isBusy}
                  style={styles.input}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Alternate Phone (Optional)</Text>
                <TextInput
                  value={alternatePhone}
                  onChangeText={setAlternatePhone}
                  placeholder="Parent or secondary number"
                  placeholderTextColor={colors.placeholder}
                  keyboardType="phone-pad"
                  editable={!isBusy}
                  style={styles.input}
                />
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Email Address (Optional)</Text>
                <TextInput
                  value={email}
                  onChangeText={setEmail}
                  placeholder="student@example.com"
                  placeholderTextColor={colors.placeholder}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  editable={!isBusy}
                  style={styles.input}
                />
              </View>

              <View style={styles.fieldGroupLast}>
                <Text style={styles.label}>Enquiry Details / Notes</Text>
                <TextInput
                  value={enquiryDetails}
                  onChangeText={setEnquiryDetails}
                  placeholder="Where this lead came from, preferred college, budget, etc."
                  placeholderTextColor={colors.placeholder}
                  multiline
                  numberOfLines={3}
                  textAlignVertical="top"
                  editable={!isBusy}
                  style={[styles.input, styles.textArea]}
                />
              </View>
            </View>

            {/* Collapsible Optional Academic Profile */}
            <View style={styles.card}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowMoreFields((v) => !v)}
                style={styles.accordionHeader}
              >
                <View style={styles.accordionTitleCol}>
                  <Text style={styles.cardTitleNoMargin}>
                    More Student Details (Optional)
                  </Text>
                  <Text style={styles.accordionSub}>
                    Parents, gender, school, 12th stream &amp; address
                  </Text>
                </View>
                <Text style={styles.accordionChevron}>
                  {showMoreFields ? '▴' : '▾'}
                </Text>
              </Pressable>

              {showMoreFields ? (
                <View style={styles.moreFieldsBody}>
                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>Gender</Text>
                    <View style={styles.genderRow}>
                      {GENDER_OPTIONS.map((opt) => {
                        const selected = gender === opt;
                        return (
                          <Pressable
                            key={opt}
                            accessibilityRole="button"
                            disabled={isBusy}
                            onPress={() => setGender(selected ? '' : opt)}
                            style={[
                              styles.genderChip,
                              selected && styles.genderChipSelected,
                            ]}
                          >
                            <Text
                              style={[
                                styles.genderChipText,
                                selected && styles.genderChipTextSelected,
                              ]}
                            >
                              {opt}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </View>
                  </View>

                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>Father&apos;s Name</Text>
                    <TextInput
                      value={fatherName}
                      onChangeText={setFatherName}
                      placeholder="Father's full name"
                      placeholderTextColor={colors.placeholder}
                      autoCapitalize="words"
                      editable={!isBusy}
                      style={styles.input}
                    />
                  </View>

                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>Mother&apos;s Name</Text>
                    <TextInput
                      value={motherName}
                      onChangeText={setMotherName}
                      placeholder="Mother's full name"
                      placeholderTextColor={colors.placeholder}
                      autoCapitalize="words"
                      editable={!isBusy}
                      style={styles.input}
                    />
                  </View>

                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>School</Text>
                    <TextInput
                      value={school}
                      onChangeText={setSchool}
                      placeholder="School / college name"
                      placeholderTextColor={colors.placeholder}
                      autoCapitalize="words"
                      editable={!isBusy}
                      style={styles.input}
                    />
                  </View>

                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>Stream in 12th</Text>
                    <TextInput
                      value={stream12th}
                      onChangeText={setStream12th}
                      placeholder="e.g. Science, Commerce, Arts"
                      placeholderTextColor={colors.placeholder}
                      autoCapitalize="words"
                      editable={!isBusy}
                      style={styles.input}
                    />
                  </View>

                  <View style={styles.fieldGroup}>
                    <Text style={styles.label}>Subjects in 12th</Text>
                    <TextInput
                      value={subjects12th}
                      onChangeText={setSubjects12th}
                      placeholder="e.g. Physics, Chemistry, Biology"
                      placeholderTextColor={colors.placeholder}
                      editable={!isBusy}
                      style={styles.input}
                    />
                  </View>

                  <View style={styles.fieldGroupLast}>
                    <Text style={styles.label}>Address</Text>
                    <TextInput
                      value={address}
                      onChangeText={setAddress}
                      placeholder="City / village / full address"
                      placeholderTextColor={colors.placeholder}
                      multiline
                      numberOfLines={2}
                      textAlignVertical="top"
                      editable={!isBusy}
                      style={[styles.input, styles.textAreaSmall]}
                    />
                  </View>
                </View>
              ) : null}
            </View>

            {/* Primary & Secondary Submit Actions */}
            <View style={styles.actionsBlock}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save External Lead and Call Now"
                disabled={isBusy}
                onPress={() => void handleSubmit(true)}
                style={({ pressed }) => [
                  styles.callSaveBtn,
                  isBusy && styles.btnDisabled,
                  pressed && styles.btnPressed,
                ]}
              >
                {submittingMode === 'call' ? (
                  <ActivityIndicator size="small" color="#FFFFFF" />
                ) : (
                  <Text style={styles.callSaveBtnText}>
                    ✆ Save &amp; Call Now
                  </Text>
                )}
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Save External Lead"
                disabled={isBusy}
                onPress={() => void handleSubmit(false)}
                style={({ pressed }) => [
                  styles.saveOnlyBtn,
                  isBusy && styles.btnDisabled,
                  pressed && styles.btnPressed,
                ]}
              >
                {submittingMode === 'save' ? (
                  <ActivityIndicator size="small" color={colors.primary} />
                ) : (
                  <Text style={styles.saveOnlyBtnText}>Save External Lead</Text>
                )}
              </Pressable>
            </View>
          </View>
        </ScrollView>
      </KeyboardAwareContainer>
    </SafeAreaView>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    safeArea: {
      flex: 1,
      backgroundColor: colors.background,
    },
    headerBar: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 12,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
      backgroundColor: colors.background,
    },
    headerTitleCol: {
      flex: 1,
      minWidth: 0,
      alignItems: 'center',
      paddingHorizontal: 10,
    },
    headerTitle: {
      fontSize: 17,
      fontWeight: '700',
      color: colors.text,
    },
    headerSubtitle: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 1,
    },
    headerSpacer: {
      width: 40,
    },
    scrollContent: {
      paddingTop: 16,
      paddingBottom: 36,
    },
    responsiveContainer: {
      width: '100%',
      alignSelf: 'center',
      gap: 14,
    },
    sourceBanner: {
      backgroundColor: colors.warningSoft,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 14,
      padding: 13,
      gap: 6,
    },
    externalPill: {
      alignSelf: 'flex-start',
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: colors.surface,
      borderRadius: 999,
      paddingHorizontal: 10,
      paddingVertical: 4,
    },
    externalDot: {
      width: 7,
      height: 7,
      borderRadius: 3.5,
      backgroundColor: colors.warning,
    },
    externalPillText: {
      fontSize: 11.5,
      fontWeight: '800',
      color: colors.warning,
    },
    sourceBannerText: {
      fontSize: 12.5,
      lineHeight: 18,
      color: colors.secondary,
      fontWeight: '500',
    },
    card: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1,
      borderColor: colors.border,
    },
    cardTitle: {
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
      marginBottom: 14,
    },
    cardTitleNoMargin: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.text,
    },
    fieldGroup: {
      marginBottom: 13,
    },
    fieldGroupLast: {
      marginBottom: 0,
    },
    label: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.secondary,
      marginBottom: 6,
    },
    requiredMark: {
      color: colors.danger,
    },
    input: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingHorizontal: 13,
      paddingVertical: 11,
      fontSize: 14.5,
      color: colors.text,
    },
    textArea: {
      minHeight: 84,
      paddingTop: 11,
    },
    textAreaSmall: {
      minHeight: 64,
      paddingTop: 11,
    },
    accordionHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
    },
    accordionTitleCol: {
      flex: 1,
      minWidth: 0,
    },
    accordionSub: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    accordionChevron: {
      fontSize: 18,
      fontWeight: '700',
      color: colors.muted,
      flexShrink: 0,
    },
    moreFieldsBody: {
      marginTop: 14,
      paddingTop: 14,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
    },
    genderRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    genderChip: {
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: colors.surfaceMuted,
      borderWidth: 1,
      borderColor: colors.border,
    },
    genderChipSelected: {
      backgroundColor: colors.accentSoft,
      borderColor: colors.primary,
    },
    genderChipText: {
      fontSize: 13,
      fontWeight: '600',
      color: colors.secondary,
    },
    genderChipTextSelected: {
      color: colors.primary,
      fontWeight: '700',
    },
    actionsBlock: {
      gap: 10,
      marginTop: 4,
    },
    callSaveBtn: {
      backgroundColor: colors.success,
      borderRadius: 14,
      paddingVertical: 15,
      alignItems: 'center',
      justifyContent: 'center',
    },
    callSaveBtnText: {
      color: '#FFFFFF',
      fontSize: 15.5,
      fontWeight: '800',
    },
    saveOnlyBtn: {
      backgroundColor: colors.surface,
      borderWidth: 1.5,
      borderColor: colors.primary,
      borderRadius: 14,
      paddingVertical: 14,
      alignItems: 'center',
      justifyContent: 'center',
    },
    saveOnlyBtnText: {
      color: colors.primary,
      fontSize: 15,
      fontWeight: '800',
    },
    btnPressed: {
      opacity: 0.82,
    },
    btnDisabled: {
      opacity: 0.55,
    },
  });
