import React, { useMemo, useState } from 'react';
import { router } from 'expo-router';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import {
  INTERESTED_STREAM_OPTIONS,
  SCIENCE_SUB_STREAM_OPTIONS,
  formatCourseFeeInr,
  formatInterestedStreamLabel,
  getCoursesForSelectedInstitutes,
} from '../services/institutes.ts';
import type {
  InstituteItem,
  InterestedStream,
  InterestedSubStream,
} from '../types/index.ts';

interface InterestedPreferencesSectionProps {
  institutes: InstituteItem[];
  loadingInstitutes: boolean;
  institutesError: string | null;
  onRetryInstitutes: () => void;
  stream: InterestedStream | '';
  subStream: InterestedSubStream | '';
  selectedInstituteIds: number[];
  selectedCourseIds: number[];
  disabled?: boolean;
  onChangeStream: (next: InterestedStream | '') => void;
  onChangeSubStream: (next: InterestedSubStream | '') => void;
  onChangeInstituteIds: (nextIds: number[]) => void;
  onChangeCourseIds: (nextIds: number[]) => void;
}

type ActiveModal = 'stream' | 'sub_stream' | 'institutes' | 'courses' | null;

export function InterestedPreferencesSection({
  institutes,
  loadingInstitutes,
  institutesError,
  onRetryInstitutes,
  stream,
  subStream,
  selectedInstituteIds,
  selectedCourseIds,
  disabled = false,
  onChangeStream,
  onChangeSubStream,
  onChangeInstituteIds,
  onChangeCourseIds,
}: InterestedPreferencesSectionProps) {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();

  const [activeModal, setActiveModal] = useState<ActiveModal>(null);
  const [instituteSearch, setInstituteSearch] = useState('');
  const [courseSearch, setCourseSearch] = useState('');

  const selectedInstitutes = useMemo(() => {
    const idSet = new Set(selectedInstituteIds);
    return institutes.filter((inst) => idSet.has(inst.id));
  }, [institutes, selectedInstituteIds]);

  const groupedAvailableCourses = useMemo(
    () => getCoursesForSelectedInstitutes(institutes, selectedInstituteIds),
    [institutes, selectedInstituteIds]
  );

  const totalAvailableCoursesCount = useMemo(
    () =>
      groupedAvailableCourses.reduce(
        (sum, group) => sum + group.courses.length,
        0
      ),
    [groupedAvailableCourses]
  );

  const selectedCourseItems = useMemo(() => {
    const idSet = new Set(selectedCourseIds);
    const matched: { id: number; name: string; instituteName: string }[] = [];
    for (const group of groupedAvailableCourses) {
      for (const course of group.courses) {
        if (idSet.has(course.id)) {
          matched.push({
            id: course.id,
            name: course.name,
            instituteName: group.institute.name,
          });
        }
      }
    }
    return matched;
  }, [groupedAvailableCourses, selectedCourseIds]);

  const filteredInstitutes = useMemo(() => {
    const q = instituteSearch.trim().toLowerCase();
    if (!q) return institutes;
    return institutes.filter(
      (inst) =>
        inst.name.toLowerCase().includes(q) ||
        inst.location.toLowerCase().includes(q) ||
        inst.code.toLowerCase().includes(q)
    );
  }, [institutes, instituteSearch]);

  const filteredCourseGroups = useMemo(() => {
    const q = courseSearch.trim().toLowerCase();
    if (!q) return groupedAvailableCourses;
    return groupedAvailableCourses
      .map((group) => ({
        institute: group.institute,
        courses: group.courses.filter(
          (course) =>
            course.name.toLowerCase().includes(q) ||
            course.stream.toLowerCase().includes(q) ||
            group.institute.name.toLowerCase().includes(q)
        ),
      }))
      .filter((group) => group.courses.length > 0);
  }, [groupedAvailableCourses, courseSearch]);

  const toggleInstituteId = (instituteId: number) => {
    const exists = selectedInstituteIds.includes(instituteId);
    const nextIds = exists
      ? selectedInstituteIds.filter((id) => id !== instituteId)
      : [...selectedInstituteIds, instituteId];
    onChangeInstituteIds(nextIds);
  };

  const toggleCourseId = (courseId: number) => {
    const exists = selectedCourseIds.includes(courseId);
    const nextIds = exists
      ? selectedCourseIds.filter((id) => id !== courseId)
      : [...selectedCourseIds, courseId];
    onChangeCourseIds(nextIds);
  };

  const streamLabel = stream
    ? INTERESTED_STREAM_OPTIONS.find((opt) => opt.value === stream)?.label || stream
    : '';
  const subStreamLabel = subStream
    ? SCIENCE_SUB_STREAM_OPTIONS.find((opt) => opt.value === subStream)?.label ||
      subStream
    : '';

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.headerTextCol}>
          <Text style={styles.sectionTitle}>Interested Student Details</Text>
          <Text style={styles.sectionHint}>
            Select stream, preferred institutes, and courses discussed with the student.
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="View Institute Fee Structure"
          onPress={() => router.push('/fee-structure')}
          style={({ pressed }) => [
            styles.feeGuidePill,
            pressed && styles.pressed,
          ]}
        >
          <Text style={styles.feeGuidePillText}>Fee Guide ›</Text>
        </Pressable>
      </View>

      {/* Dropdown 1: Stream */}
      <View style={styles.fieldBlock}>
        <Text style={styles.fieldLabel}>i) Stream</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Select Stream"
          disabled={disabled}
          onPress={() => setActiveModal('stream')}
          style={({ pressed }) => [
            styles.dropdownTrigger,
            Boolean(stream) && styles.dropdownTriggerActive,
            pressed && !disabled && styles.pressed,
          ]}
        >
          <Text
            style={[
              styles.dropdownTriggerText,
              !stream && styles.dropdownPlaceholderText,
            ]}
            numberOfLines={1}
          >
            {streamLabel || 'Select stream (Arts, Science, Commerce)'}
          </Text>
          <Text style={styles.dropdownChevron}>▾</Text>
        </Pressable>

        {/* Conditional Science Sub-Stream Dropdown */}
        {stream === 'SCIENCE' ? (
          <View style={styles.subStreamBox}>
            <Text style={styles.subFieldLabel}>Science Sub-Stream</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Select Science Sub-Stream"
              disabled={disabled}
              onPress={() => setActiveModal('sub_stream')}
              style={({ pressed }) => [
                styles.dropdownTrigger,
                Boolean(subStream) && styles.dropdownTriggerActive,
                pressed && !disabled && styles.pressed,
              ]}
            >
              <Text
                style={[
                  styles.dropdownTriggerText,
                  !subStream && styles.dropdownPlaceholderText,
                ]}
                numberOfLines={1}
              >
                {subStreamLabel || 'Select Bioscience or Pure Science'}
              </Text>
              <Text style={styles.dropdownChevron}>▾</Text>
            </Pressable>
            <View style={styles.quickChipsRow}>
              {SCIENCE_SUB_STREAM_OPTIONS.map((opt) => {
                const selected = subStream === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    disabled={disabled}
                    onPress={() =>
                      onChangeSubStream(selected ? '' : opt.value)
                    }
                    style={[
                      styles.subChip,
                      selected && styles.subChipSelected,
                    ]}
                  >
                    <Text
                      style={[
                        styles.subChipText,
                        selected && styles.subChipTextSelected,
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}
      </View>

      {/* Dropdown 2: Institutes (Multi-select) */}
      <View style={styles.fieldBlock}>
        <View style={styles.fieldLabelRow}>
          <Text style={styles.fieldLabel}>ii) Institutes (Multiple Selection)</Text>
          {selectedInstitutes.length > 0 ? (
            <Text style={styles.countBadgeText}>
              {selectedInstitutes.length} selected
            </Text>
          ) : null}
        </View>

        {loadingInstitutes && institutes.length === 0 ? (
          <View style={styles.loadingRow}>
            <ActivityIndicator size="small" color={colors.primary} />
            <Text style={styles.loadingText}>Loading institutes from CRM…</Text>
          </View>
        ) : institutesError && institutes.length === 0 ? (
          <View style={styles.inlineErrorBox}>
            <Text style={styles.inlineErrorText}>{institutesError}</Text>
            <Pressable
              accessibilityRole="button"
              onPress={onRetryInstitutes}
              style={styles.inlineRetryBtn}
            >
              <Text style={styles.inlineRetryText}>Retry</Text>
            </Pressable>
          </View>
        ) : institutes.length === 0 ? (
          <View style={styles.emptyNoticeBox}>
            <Text style={styles.emptyNoticeText}>
              No active institutes configured yet. Ask your administrator to add institutes in CRM.
            </Text>
          </View>
        ) : (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Select Institutes"
              disabled={disabled}
              onPress={() => {
                setInstituteSearch('');
                setActiveModal('institutes');
              }}
              style={({ pressed }) => [
                styles.dropdownTrigger,
                selectedInstitutes.length > 0 && styles.dropdownTriggerActive,
                pressed && !disabled && styles.pressed,
              ]}
            >
              <Text
                style={[
                  styles.dropdownTriggerText,
                  selectedInstitutes.length === 0 && styles.dropdownPlaceholderText,
                ]}
                numberOfLines={1}
              >
                {selectedInstitutes.length > 0
                  ? selectedInstitutes.map((i) => i.name).join(', ')
                  : 'Select one or more institutes…'}
              </Text>
              <Text style={styles.dropdownChevron}>▾</Text>
            </Pressable>

            {selectedInstitutes.length > 0 ? (
              <View style={styles.selectedChipsWrap}>
                {selectedInstitutes.map((inst) => (
                  <View key={inst.id} style={styles.selectedChip}>
                    <Text style={styles.selectedChipText} numberOfLines={1}>
                      {inst.name}
                    </Text>
                    {!disabled ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Remove ${inst.name}`}
                        onPress={() => toggleInstituteId(inst.id)}
                        hitSlop={8}
                      >
                        <Text style={styles.selectedChipRemove}>×</Text>
                      </Pressable>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}
          </>
        )}
      </View>

      {/* Dropdown 3: Courses against Selected Institutes (Multi-select) */}
      <View style={styles.fieldBlockLast}>
        <View style={styles.fieldLabelRow}>
          <Text style={styles.fieldLabel}>
            iii) Courses for Selected Institutes (Multiple)
          </Text>
          {selectedCourseItems.length > 0 ? (
            <Text style={styles.countBadgeText}>
              {selectedCourseItems.length} selected
            </Text>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Select Courses"
          disabled={disabled || selectedInstituteIds.length === 0}
          onPress={() => {
            setCourseSearch('');
            setActiveModal('courses');
          }}
          style={({ pressed }) => [
            styles.dropdownTrigger,
            selectedCourseItems.length > 0 && styles.dropdownTriggerActive,
            selectedInstituteIds.length === 0 && styles.dropdownTriggerDisabled,
            pressed && !disabled && selectedInstituteIds.length > 0 && styles.pressed,
          ]}
        >
          <Text
            style={[
              styles.dropdownTriggerText,
              selectedCourseItems.length === 0 && styles.dropdownPlaceholderText,
            ]}
            numberOfLines={1}
          >
            {selectedInstituteIds.length === 0
              ? 'Select institute(s) first to choose courses'
              : selectedCourseItems.length > 0
                ? selectedCourseItems.map((c) => c.name).join(', ')
                : totalAvailableCoursesCount > 0
                  ? `Choose from ${totalAvailableCoursesCount} available course${totalAvailableCoursesCount === 1 ? '' : 's'}…`
                  : 'No courses listed under selected institute(s)'}
          </Text>
          <Text style={styles.dropdownChevron}>▾</Text>
        </Pressable>

        {selectedCourseItems.length > 0 ? (
          <View style={styles.selectedChipsWrap}>
            {selectedCourseItems.map((course) => (
              <View key={course.id} style={styles.selectedCourseChip}>
                <Text style={styles.selectedCourseChipText} numberOfLines={1}>
                  {course.name} · {course.instituteName}
                </Text>
                {!disabled ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${course.name}`}
                    onPress={() => toggleCourseId(course.id)}
                    hitSlop={8}
                  >
                    <Text style={styles.selectedCourseChipRemove}>×</Text>
                  </Pressable>
                ) : null}
              </View>
            ))}
          </View>
        ) : null}
      </View>

      {/* Stream Picker Modal */}
      <Modal
        visible={activeModal === 'stream'}
        transparent
        animationType="slide"
        onRequestClose={() => setActiveModal(null)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            style={styles.modalDismissLayer}
            onPress={() => setActiveModal(null)}
          />
          <View style={styles.modalSheet}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Select Stream</Text>
              <Pressable onPress={() => setActiveModal(null)} hitSlop={10}>
                <Text style={styles.modalDoneText}>Close</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.modalList}>
              {INTERESTED_STREAM_OPTIONS.map((opt) => {
                const selected = stream === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    accessibilityRole="button"
                    onPress={() => {
                      onChangeStream(opt.value);
                      if (opt.value !== 'SCIENCE') {
                        onChangeSubStream('');
                      }
                      setActiveModal(null);
                    }}
                    style={[
                      styles.modalOptionRow,
                      selected && styles.modalOptionRowSelected,
                    ]}
                  >
                    <View style={styles.modalOptionTextCol}>
                      <Text
                        style={[
                          styles.modalOptionTitle,
                          selected && styles.modalOptionTitleSelected,
                        ]}
                      >
                        {opt.label}
                      </Text>
                      {opt.value === 'SCIENCE' ? (
                        <Text style={styles.modalOptionSub}>
                          Includes Bioscience &amp; Pure Science options
                        </Text>
                      ) : null}
                    </View>
                    <View
                      style={[
                        styles.radioOuter,
                        selected && styles.radioOuterSelected,
                      ]}
                    >
                      {selected ? <View style={styles.radioInner} /> : null}
                    </View>
                  </Pressable>
                );
              })}
              {stream ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    onChangeStream('');
                    onChangeSubStream('');
                    setActiveModal(null);
                  }}
                  style={styles.clearOptionBtn}
                >
                  <Text style={styles.clearOptionText}>Clear Stream Selection</Text>
                </Pressable>
              ) : null}
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Science Sub-Stream Picker Modal */}
      <Modal
        visible={activeModal === 'sub_stream'}
        transparent
        animationType="slide"
        onRequestClose={() => setActiveModal(null)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            style={styles.modalDismissLayer}
            onPress={() => setActiveModal(null)}
          />
          <View style={styles.modalSheet}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>Select Science Sub-Stream</Text>
              <Pressable onPress={() => setActiveModal(null)} hitSlop={10}>
                <Text style={styles.modalDoneText}>Close</Text>
              </Pressable>
            </View>
            <ScrollView style={styles.modalList}>
              {SCIENCE_SUB_STREAM_OPTIONS.map((opt) => {
                const selected = subStream === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    accessibilityRole="button"
                    onPress={() => {
                      onChangeSubStream(opt.value);
                      setActiveModal(null);
                    }}
                    style={[
                      styles.modalOptionRow,
                      selected && styles.modalOptionRowSelected,
                    ]}
                  >
                    <View style={styles.modalOptionTextCol}>
                      <Text
                        style={[
                          styles.modalOptionTitle,
                          selected && styles.modalOptionTitleSelected,
                        ]}
                      >
                        {opt.label}
                      </Text>
                      <Text style={styles.modalOptionSub}>
                        {opt.value === 'BIOSCIENCE'
                          ? 'PCB / Biology-oriented Science stream'
                          : 'PCM / Mathematics-oriented Science stream'}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.radioOuter,
                        selected && styles.radioOuterSelected,
                      ]}
                    >
                      {selected ? <View style={styles.radioInner} /> : null}
                    </View>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        </View>
      </Modal>

      {/* Multi-Select Institutes Modal */}
      <Modal
        visible={activeModal === 'institutes'}
        transparent
        animationType="slide"
        onRequestClose={() => setActiveModal(null)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            style={styles.modalDismissLayer}
            onPress={() => setActiveModal(null)}
          />
          <View style={styles.modalSheetTall}>
            <View style={styles.modalHeader}>
              <View>
                <Text style={styles.modalTitle}>Select Institutes</Text>
                <Text style={styles.modalSubtitle}>
                  {selectedInstituteIds.length} selected · Multiple selection allowed
                </Text>
              </View>
              <Pressable onPress={() => setActiveModal(null)} hitSlop={10}>
                <Text style={styles.modalDoneText}>Done</Text>
              </Pressable>
            </View>

            <View style={styles.modalSearchWrap}>
              <TextInput
                value={instituteSearch}
                onChangeText={setInstituteSearch}
                placeholder="Search institute name or location…"
                placeholderTextColor={colors.placeholder}
                style={styles.modalSearchInput}
              />
            </View>

            <ScrollView style={styles.modalList} keyboardShouldPersistTaps="handled">
              {filteredInstitutes.length === 0 ? (
                <Text style={styles.modalEmptyText}>
                  No institutes match “{instituteSearch}”.
                </Text>
              ) : (
                filteredInstitutes.map((inst) => {
                  const selected = selectedInstituteIds.includes(inst.id);
                  return (
                    <Pressable
                      key={inst.id}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked: selected }}
                      onPress={() => toggleInstituteId(inst.id)}
                      style={[
                        styles.modalOptionRow,
                        selected && styles.modalOptionRowSelected,
                      ]}
                    >
                      <View style={styles.modalOptionTextCol}>
                        <Text
                          style={[
                            styles.modalOptionTitle,
                            selected && styles.modalOptionTitleSelected,
                          ]}
                        >
                          {inst.name}
                        </Text>
                        <Text style={styles.modalOptionSub}>
                          {inst.location ? `${inst.location} · ` : ''}
                          {inst.courses.length}{' '}
                          {inst.courses.length === 1 ? 'course' : 'courses'}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.checkboxBox,
                          selected && styles.checkboxBoxSelected,
                        ]}
                      >
                        {selected ? (
                          <Text style={styles.checkboxMark}>✓</Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })
              )}
            </ScrollView>

            <View style={styles.modalFooterRow}>
              <Pressable
                onPress={() => onChangeInstituteIds([])}
                style={styles.modalSecondaryBtn}
              >
                <Text style={styles.modalSecondaryBtnText}>Clear All</Text>
              </Pressable>
              <Pressable
                onPress={() => setActiveModal(null)}
                style={styles.modalPrimaryBtn}
              >
                <Text style={styles.modalPrimaryBtnText}>
                  Apply ({selectedInstituteIds.length})
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>

      {/* Multi-Select Courses Modal (Filtered by Selected Institutes) */}
      <Modal
        visible={activeModal === 'courses'}
        transparent
        animationType="slide"
        onRequestClose={() => setActiveModal(null)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            style={styles.modalDismissLayer}
            onPress={() => setActiveModal(null)}
          />
          <View style={styles.modalSheetTall}>
            <View style={styles.modalHeader}>
              <View>
                <Text style={styles.modalTitle}>Select Courses</Text>
                <Text style={styles.modalSubtitle}>
                  Showing courses for {selectedInstitutes.length} selected{' '}
                  {selectedInstitutes.length === 1 ? 'institute' : 'institutes'}
                  {stream ? ` · ${formatInterestedStreamLabel(stream, subStream)}` : ''}
                </Text>
              </View>
              <Pressable onPress={() => setActiveModal(null)} hitSlop={10}>
                <Text style={styles.modalDoneText}>Done</Text>
              </Pressable>
            </View>

            <View style={styles.modalSearchWrap}>
              <TextInput
                value={courseSearch}
                onChangeText={setCourseSearch}
                placeholder="Search course name, stream, or institute…"
                placeholderTextColor={colors.placeholder}
                style={styles.modalSearchInput}
              />
            </View>

            <ScrollView style={styles.modalList} keyboardShouldPersistTaps="handled">
              {filteredCourseGroups.length === 0 ? (
                <Text style={styles.modalEmptyText}>
                  {courseSearch.trim()
                    ? `No courses match “${courseSearch}”.`
                    : 'No courses are configured under the selected institute(s) yet.'}
                </Text>
              ) : (
                filteredCourseGroups.map((group) => (
                  <View key={group.institute.id} style={styles.courseGroupBlock}>
                    <Text style={styles.courseGroupHeading}>
                      {group.institute.name}
                      {group.institute.location ? ` · ${group.institute.location}` : ''}
                    </Text>
                    {group.courses.length === 0 ? (
                      <Text style={styles.courseGroupEmpty}>
                        No active courses listed for this institute.
                      </Text>
                    ) : (
                      group.courses.map((course) => {
                        const selected = selectedCourseIds.includes(course.id);
                        const feeVal = course.effective_total_fee ?? course.total_fee;
                        return (
                          <Pressable
                            key={course.id}
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked: selected }}
                            onPress={() => toggleCourseId(course.id)}
                            style={[
                              styles.modalOptionRow,
                              selected && styles.modalOptionRowSelected,
                            ]}
                          >
                            <View style={styles.modalOptionTextCol}>
                              <Text
                                style={[
                                  styles.modalOptionTitle,
                                  selected && styles.modalOptionTitleSelected,
                                ]}
                              >
                                {course.name}
                              </Text>
                              <Text style={styles.modalOptionSub}>
                                {[
                                  course.duration || null,
                                  course.stream || null,
                                  feeVal ? `Fee: ${formatCourseFeeInr(feeVal)}` : null,
                                ]
                                  .filter(Boolean)
                                  .join(' · ') || 'Active course'}
                              </Text>
                            </View>
                            <View
                              style={[
                                styles.checkboxBox,
                                selected && styles.checkboxBoxSelected,
                              ]}
                            >
                              {selected ? (
                                <Text style={styles.checkboxMark}>✓</Text>
                              ) : null}
                            </View>
                          </Pressable>
                        );
                      })
                    )}
                  </View>
                ))
              )}
            </ScrollView>

            <View style={styles.modalFooterRow}>
              <Pressable
                onPress={() => onChangeCourseIds([])}
                style={styles.modalSecondaryBtn}
              >
                <Text style={styles.modalSecondaryBtnText}>Clear All</Text>
              </Pressable>
              <Pressable
                onPress={() => setActiveModal(null)}
                style={styles.modalPrimaryBtn}
              >
                <Text style={styles.modalPrimaryBtnText}>
                  Apply ({selectedCourseIds.length})
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    card: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      padding: 16,
      borderWidth: 1.5,
      borderColor: colors.primary,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      justifyContent: 'space-between',
      gap: 10,
      marginBottom: 14,
    },
    headerTextCol: {
      flex: 1,
      minWidth: 0,
    },
    sectionTitle: {
      fontSize: 15.5,
      fontWeight: '700',
      color: colors.text,
    },
    sectionHint: {
      fontSize: 12.5,
      lineHeight: 17.5,
      color: colors.muted,
      marginTop: 3,
    },
    feeGuidePill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.primary,
    },
    feeGuidePillText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
    },
    fieldBlock: {
      marginBottom: 14,
    },
    fieldBlockLast: {
      marginBottom: 2,
    },
    fieldLabelRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 6,
    },
    fieldLabel: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.text,
      marginBottom: 6,
    },
    countBadgeText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.primary,
      marginBottom: 6,
    },
    dropdownTrigger: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingHorizontal: 13,
      paddingVertical: 12,
      minHeight: 46,
    },
    dropdownTriggerActive: {
      borderColor: colors.primary,
      backgroundColor: colors.accentSoft,
    },
    dropdownTriggerDisabled: {
      opacity: 0.58,
    },
    dropdownTriggerText: {
      flex: 1,
      fontSize: 14,
      fontWeight: '600',
      color: colors.text,
    },
    dropdownPlaceholderText: {
      color: colors.muted,
      fontWeight: '500',
    },
    dropdownChevron: {
      fontSize: 15,
      color: colors.muted,
      fontWeight: '700',
    },
    subStreamBox: {
      marginTop: 10,
      padding: 12,
      borderRadius: 12,
      backgroundColor: colors.surfaceMuted,
      borderWidth: 1,
      borderColor: colors.border,
    },
    subFieldLabel: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.secondary,
      marginBottom: 6,
    },
    quickChipsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 8,
    },
    subChip: {
      paddingHorizontal: 12,
      paddingVertical: 7,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
    },
    subChipSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.primary,
    },
    subChipText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.text,
    },
    subChipTextSelected: {
      color: colors.onPrimary,
    },
    selectedChipsWrap: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 7,
      marginTop: 8,
    },
    selectedChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      maxWidth: '100%',
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: colors.accentSoft,
      borderWidth: 1,
      borderColor: colors.primary,
    },
    selectedChipText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
      flexShrink: 1,
    },
    selectedChipRemove: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.primary,
      lineHeight: 16,
    },
    selectedCourseChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      maxWidth: '100%',
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
      backgroundColor: colors.successSoft,
      borderWidth: 1,
      borderColor: colors.success,
    },
    selectedCourseChipText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.success,
      flexShrink: 1,
    },
    selectedCourseChipRemove: {
      fontSize: 15,
      fontWeight: '800',
      color: colors.success,
      lineHeight: 16,
    },
    loadingRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingVertical: 10,
    },
    loadingText: {
      fontSize: 13,
      color: colors.muted,
    },
    inlineErrorBox: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 10,
      padding: 10,
      borderRadius: 10,
      backgroundColor: colors.dangerSoft,
    },
    inlineErrorText: {
      flex: 1,
      fontSize: 12.5,
      color: colors.danger,
    },
    inlineRetryBtn: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 8,
      backgroundColor: colors.surface,
    },
    inlineRetryText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.danger,
    },
    emptyNoticeBox: {
      padding: 11,
      borderRadius: 10,
      backgroundColor: colors.surfaceMuted,
    },
    emptyNoticeText: {
      fontSize: 12.5,
      lineHeight: 17.5,
      color: colors.muted,
    },
    pressed: {
      opacity: 0.8,
    },
    modalBackdrop: {
      flex: 1,
      backgroundColor: 'rgba(0,0,0,0.48)',
      justifyContent: 'flex-end',
    },
    modalDismissLayer: {
      flex: 1,
    },
    modalSheet: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 22,
      borderTopRightRadius: 22,
      paddingBottom: 24,
      maxHeight: '62%',
    },
    modalSheetTall: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 22,
      borderTopRightRadius: 22,
      paddingBottom: 20,
      maxHeight: '82%',
    },
    modalHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 18,
      paddingVertical: 15,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    modalTitle: {
      fontSize: 16.5,
      fontWeight: '800',
      color: colors.text,
    },
    modalSubtitle: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    modalDoneText: {
      fontSize: 14.5,
      fontWeight: '700',
      color: colors.primary,
    },
    modalSearchWrap: {
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 6,
    },
    modalSearchInput: {
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 11,
      paddingHorizontal: 12,
      paddingVertical: 10,
      fontSize: 14,
      color: colors.text,
    },
    modalList: {
      paddingHorizontal: 16,
      paddingTop: 8,
    },
    modalEmptyText: {
      fontSize: 13.5,
      color: colors.muted,
      textAlign: 'center',
      paddingVertical: 24,
    },
    modalOptionRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      paddingHorizontal: 13,
      paddingVertical: 12,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.background,
      marginBottom: 8,
    },
    modalOptionRowSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.accentSoft,
    },
    modalOptionTextCol: {
      flex: 1,
      minWidth: 0,
    },
    modalOptionTitle: {
      fontSize: 14.5,
      fontWeight: '700',
      color: colors.text,
    },
    modalOptionTitleSelected: {
      color: colors.primary,
    },
    modalOptionSub: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    radioOuter: {
      width: 20,
      height: 20,
      borderRadius: 10,
      borderWidth: 2,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    radioOuterSelected: {
      borderColor: colors.primary,
    },
    radioInner: {
      width: 10,
      height: 10,
      borderRadius: 5,
      backgroundColor: colors.primary,
    },
    checkboxBox: {
      width: 22,
      height: 22,
      borderRadius: 6,
      borderWidth: 1.5,
      borderColor: colors.border,
      backgroundColor: colors.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    checkboxBoxSelected: {
      borderColor: colors.primary,
      backgroundColor: colors.primary,
    },
    checkboxMark: {
      color: colors.onPrimary,
      fontSize: 13,
      fontWeight: '800',
    },
    clearOptionBtn: {
      paddingVertical: 12,
      alignItems: 'center',
    },
    clearOptionText: {
      fontSize: 13.5,
      fontWeight: '700',
      color: colors.danger,
    },
    courseGroupBlock: {
      marginBottom: 12,
    },
    courseGroupHeading: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.secondary,
      textTransform: 'uppercase',
      letterSpacing: 0.4,
      marginBottom: 6,
      marginTop: 2,
    },
    courseGroupEmpty: {
      fontSize: 12.5,
      color: colors.muted,
      paddingVertical: 6,
    },
    modalFooterRow: {
      flexDirection: 'row',
      gap: 10,
      paddingHorizontal: 16,
      paddingTop: 12,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    modalSecondaryBtn: {
      flex: 1,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      paddingVertical: 12,
      alignItems: 'center',
    },
    modalSecondaryBtnText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.text,
    },
    modalPrimaryBtn: {
      flex: 2,
      borderRadius: 12,
      backgroundColor: colors.primary,
      paddingVertical: 12,
      alignItems: 'center',
    },
    modalPrimaryBtnText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.onPrimary,
    },
  });
