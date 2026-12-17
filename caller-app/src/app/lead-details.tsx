import React, { useCallback, useState } from 'react';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AnimatedBackButton } from '../components/AnimatedBackButton.tsx';
import { CallRecordingPlayer } from '../components/CallRecordingPlayer.tsx';
import { ErrorBanner } from '../components/ErrorBanner.tsx';
import { LeadStatusBadge } from '../components/LeadStatusBadge.tsx';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles, useAppTheme } from '../context/AppThemeContext.tsx';
import { useAuth } from '../context/AuthContext.tsx';
import { ApiError } from '../services/api.ts';
import { fetchMyCallHistory } from '../services/calls.ts';
import { openNativeDialer } from '../services/dialer.ts';
import { completeFollowUp, fetchMyFollowUps } from '../services/followUps.ts';
import { formatInterestedStreamLabel } from '../services/institutes.ts';
import { fetchAssignedLeadDetail } from '../services/leads.ts';
import { stopCallRecording } from '../services/recordingPlayback.ts';
import { attachManualRecordingToCall } from '../services/recordingSyncEngine.ts';
import type {
  CallHistoryItem,
  EmployeeFollowUp,
  EmployeeLead,
} from '../types/index.ts';
import {
  formatDateTime,
  formatDurationSeconds,
  getInitials,
} from '../utils/format.ts';
import { useResponsiveLayout } from '../utils/responsive.ts';

function DetailField({
  label,
  value,
  colors,
  isLast = false,
}: {
  label: string;
  value: string;
  colors: AppColors;
  isLast?: boolean;
}) {
  return (
    <View
      style={[
        fieldStyles.row,
        !isLast && {
          borderBottomWidth: StyleSheet.hairlineWidth,
          borderBottomColor: colors.border,
        },
      ]}
    >
      <Text style={[fieldStyles.label, { color: colors.muted }]}>{label}</Text>
      <Text style={[fieldStyles.value, { color: colors.text }]} selectable>
        {value || 'Not provided'}
      </Text>
    </View>
  );
}

const fieldStyles = StyleSheet.create({
  row: {
    paddingVertical: 12,
  },
  label: {
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 4,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  value: {
    fontSize: 15,
    fontWeight: '600',
  },
});

export default function LeadDetailsScreen() {
  const styles = useAppStyles(createStyles);
  const { colors } = useAppTheme();
  const { user } = useAuth();
  const { id } = useLocalSearchParams<{ id?: string }>();
  const { horizontalPadding, contentMaxWidth } = useResponsiveLayout();

  const [lead, setLead] = useState<EmployeeLead | null>(null);
  const [pendingFollowUps, setPendingFollowUps] = useState<EmployeeFollowUp[]>(
    []
  );
  const [recentCalls, setRecentCalls] = useState<CallHistoryItem[]>([]);
  const [totalCallsCount, setTotalCallsCount] = useState(0);
  const [callsPageNum, setCallsPageNum] = useState(1);
  const [callsHasMore, setCallsHasMore] = useState(false);
  const [loadingMoreCalls, setLoadingMoreCalls] = useState(false);
  const [playingCallId, setPlayingCallId] = useState<number | null>(null);
  const [attachingCallId, setAttachingCallId] = useState<number | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);

  const [dialerBanner, setDialerBanner] = useState<{
    phone: string;
    openedAtIso: string;
  } | null>(null);
  const [dialerError, setDialerError] = useState<string | null>(null);
  const [completingFollowUpId, setCompletingFollowUpId] = useState<
    number | null
  >(null);

  const loadLeadAndActivity = useCallback(
    async (isPullRefresh = false) => {
      if (!id) {
        setError('Lead ID is missing.');
        setLoading(false);
        return;
      }

      if (isPullRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      setNotFound(false);

      try {
        const numericId = Number(id);
        const [leadData, followUpsPage, callsPage] = await Promise.all([
          fetchAssignedLeadDetail(numericId),
          fetchMyFollowUps(
            { lead_id: numericId, status: 'PENDING', page: 1, page_size: 10 },
            { enrichLeadPhones: false }
          ).catch(() => ({
            count: 0,
            next: null,
            previous: null,
            results: [],
          })),
          fetchMyCallHistory({ lead_id: numericId, page: 1, page_size: 20 }).catch(
            () => ({ count: 0, next: null, previous: null, results: [] })
          ),
        ]);

        setLead(leadData);
        setPendingFollowUps(followUpsPage.results);
        setRecentCalls(callsPage.results);
        setTotalCallsCount(callsPage.count);
        setCallsPageNum(1);
        setCallsHasMore(Boolean(callsPage.next));
      } catch (err) {
        if (
          err instanceof ApiError &&
          (err.status === 404 || err.status === 403)
        ) {
          setNotFound(true);
          setError(
            'This lead is no longer assigned to your account or has been archived.'
          );
        } else if (err instanceof Error) {
          setError(err.message);
        } else {
          setError('Could not load lead details. Please try again.');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [id]
  );

  useFocusEffect(
    useCallback(() => {
      void loadLeadAndActivity(false);
      return () => {
        setPlayingCallId(null);
        void stopCallRecording();
      };
    }, [loadLeadAndActivity])
  );

  const handleLoadMoreCalls = async () => {
    if (!lead || loadingMoreCalls || !callsHasMore) return;
    setLoadingMoreCalls(true);
    try {
      const nextPage = callsPageNum + 1;
      const res = await fetchMyCallHistory({
        lead_id: lead.id,
        page: nextPage,
        page_size: 20,
      });
      setRecentCalls((prev) => {
        const seen = new Set(prev.map((c) => c.id));
        const merged = [...prev];
        for (const item of res.results) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        return merged;
      });
      setTotalCallsCount(res.count);
      setCallsPageNum(nextPage);
      setCallsHasMore(Boolean(res.next));
    } catch {
      // Ignore transient load-more errors
    } finally {
      setLoadingMoreCalls(false);
    }
  };

  const handleAttachRecording = async (call: CallHistoryItem) => {
    if (!user?.id || attachingCallId !== null) return;
    setAttachingCallId(call.id);
    try {
      const res = await attachManualRecordingToCall({
        userId: user.id,
        callId: call.id,
        leadId: call.lead_id,
        leadName: lead?.name || call.lead_name,
        startedAtIso: call.started_at,
        endedAtIso: call.ended_at,
        durationSeconds: call.duration_seconds,
      });
      if (!res.cancelled) {
        Alert.alert(
          res.uploaded ? 'Recording Synced' : 'Upload Failed',
          res.message
        );
        if (res.uploaded) {
          setRecentCalls((prev) =>
            prev.map((c) =>
              c.id === call.id ? { ...c, has_recording: true } : c
            )
          );
        }
      }
    } finally {
      setAttachingCallId(null);
    }
  };

  const handleClickToCall = async (rawPhone: string) => {
    setDialerError(null);
    setPlayingCallId(null);
    void stopCallRecording();
    try {
      const result = await openNativeDialer(rawPhone);
      setDialerBanner({
        phone: result.normalizedPhone,
        openedAtIso: result.openedAtIso,
      });
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to open phone dialer for this number.';
      setDialerError(msg);
      Alert.alert('Cannot Place Call', msg);
    }
  };

  const handleCompleteFollowUp = (followUp: EmployeeFollowUp) => {
    if (completingFollowUpId !== null) return;
    Alert.alert(
      'Complete Follow-Up',
      'Mark this pending follow-up as completed?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Mark Completed',
          onPress: () => {
            setCompletingFollowUpId(followUp.id);
            void completeFollowUp(followUp.id)
              .then(() => loadLeadAndActivity(true))
              .catch((err) => {
                Alert.alert(
                  'Error',
                  err instanceof Error
                    ? err.message
                    : 'Could not mark follow-up completed.'
                );
              })
              .finally(() => setCompletingFollowUpId(null));
          },
        },
      ]
    );
  };

  return (
    <SafeAreaView style={styles.safeArea}>
      {/* Top Navigation Bar */}
      <View
        style={[
          styles.headerBar,
          { paddingHorizontal: horizontalPadding },
        ]}
      >
        <AnimatedBackButton fallbackHref="/(tabs)/leads" />
        <View style={styles.headerTitleCol}>
          <Text style={styles.headerTitle} numberOfLines={1}>
            Lead Details
          </Text>
          {id ? <Text style={styles.headerSubtitle}>Lead #{id}</Text> : null}
        </View>
        <View style={styles.headerSpacer} />
      </View>

      {loading && !lead ? (
        <View style={styles.centerState}>
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={styles.centerStateSubtitle}>Loading lead details…</Text>
        </View>
      ) : notFound || (!lead && error) ? (
        <View style={styles.centerState}>
          <Text style={styles.centerStateTitle}>
            {notFound ? 'Lead Unavailable' : 'Could Not Load Lead'}
          </Text>
          <Text style={styles.centerStateSubtitle}>
            {error || 'This lead could not be loaded.'}
          </Text>
          <View style={styles.errorActionsRow}>
            {!notFound ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => void loadLeadAndActivity(false)}
                style={styles.primaryBtn}
              >
                <Text style={styles.primaryBtnText}>Retry</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => router.replace('/(tabs)/leads')}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>Back to Assigned Leads</Text>
            </Pressable>
          </View>
        </View>
      ) : lead ? (
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            { paddingHorizontal: horizontalPadding },
          ]}
          showsVerticalScrollIndicator={false}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void loadLeadAndActivity(true)}
              tintColor={colors.primary}
            />
          }
        >
          <View
            style={[
              styles.responsiveContainer,
              { maxWidth: contentMaxWidth },
            ]}
          >
            {error ? (
              <ErrorBanner
                message={error}
                actionLabel="Retry"
                onAction={() => void loadLeadAndActivity(true)}
              />
            ) : null}

            {dialerError ? (
              <ErrorBanner
                message={dialerError}
                onDismiss={() => setDialerError(null)}
              />
            ) : null}

            {dialerBanner ? (
              <ErrorBanner
                variant="info"
                message={`Dialer opened for ${dialerBanner.phone}. Opening the dialer does not automatically log a call — tap "Log Call Outcome" once your call finishes.`}
                actionLabel="Log Outcome"
                onAction={() =>
                  router.push({
                    pathname: '/log-call',
                    params: {
                      leadId: String(lead.id),
                      leadName: lead.name,
                      leadPhone: dialerBanner.phone,
                      dialerOpenedAt: dialerBanner.openedAtIso,
                    },
                  })
                }
                onDismiss={() => setDialerBanner(null)}
              />
            ) : null}

            {/* Lead Identity & Primary Calling Actions Card */}
            <View style={styles.heroCard}>
              <View style={styles.heroTopRow}>
                <View style={styles.heroAvatar}>
                  <Text style={styles.heroAvatarText}>
                    {getInitials(lead.name)}
                  </Text>
                </View>
                <View style={styles.heroTitleCol}>
                  <Text style={styles.leadName} selectable>
                    {lead.name}
                  </Text>
                  <Text
                    style={styles.leadPrimaryPhone}
                    numberOfLines={1}
                    selectable
                  >
                    {lead.phone}
                  </Text>
                </View>
              </View>

              <View style={styles.heroBadgesRow}>
                <LeadStatusBadge status={lead.status} />
                {lead.is_external ? (
                  <View style={styles.externalLeadBadge}>
                    <View style={styles.externalLeadDot} />
                    <Text style={styles.externalLeadBadgeText}>External Lead</Text>
                  </View>
                ) : null}
                {lead.course_interest ? (
                  <View style={styles.courseTag}>
                    <Text style={styles.courseTagText}>
                      {lead.course_interest}
                    </Text>
                  </View>
                ) : null}
              </View>

              {/* Activity Counter Strip */}
              <View style={styles.activityStrip}>
                <View style={styles.activityStripItem}>
                  <Text style={styles.activityStripValue}>
                    {pendingFollowUps.length}
                  </Text>
                  <Text style={styles.activityStripLabel}>
                    Pending Follow-Ups
                  </Text>
                </View>
                <View style={styles.activityStripDivider} />
                <View style={styles.activityStripItem}>
                  <Text style={styles.activityStripValue}>
                    {totalCallsCount}
                  </Text>
                  <Text style={styles.activityStripLabel}>Logged Calls</Text>
                </View>
              </View>

              {/* Primary Click-to-Call Button */}
              <View style={styles.callActionsBlock}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`Call ${lead.name} at ${lead.phone}`}
                  onPress={() => void handleClickToCall(lead.phone)}
                  style={({ pressed }) => [
                    styles.callButton,
                    pressed && styles.buttonPressed,
                  ]}
                >
                  <Text style={styles.callButtonText}>
                    ✆ Call {lead.phone || 'Lead'}
                  </Text>
                </Pressable>

                {lead.alternate_phone ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Call alternate number ${lead.alternate_phone}`}
                    onPress={() => void handleClickToCall(lead.alternate_phone)}
                    style={({ pressed }) => [
                      styles.altCallButton,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.altCallButtonText}>
                      Call Alternate ({lead.alternate_phone})
                    </Text>
                  </Pressable>
                ) : null}

                <View style={styles.workflowActionsRow}>
                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      router.push({
                        pathname: '/log-call',
                        params: {
                          leadId: String(lead.id),
                          leadName: lead.name,
                          leadPhone: lead.phone,
                          dialerOpenedAt: dialerBanner?.openedAtIso,
                        },
                      })
                    }
                    style={({ pressed }) => [
                      styles.workflowPrimaryBtn,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.workflowPrimaryBtnText}>
                      Log Call Outcome
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    onPress={() =>
                      router.push({
                        pathname: '/schedule-followup',
                        params: {
                          mode: 'create',
                          leadId: String(lead.id),
                          leadName: lead.name,
                        },
                      })
                    }
                    style={({ pressed }) => [
                      styles.workflowSecondaryBtn,
                      pressed && styles.buttonPressed,
                    ]}
                  >
                    <Text style={styles.workflowSecondaryBtnText}>
                      Schedule Follow-Up
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>

            {/* Pending Follow-Ups for This Lead */}
            <View style={styles.sectionCard}>
              <View style={styles.sectionHeaderRow}>
                <Text style={styles.sectionTitle}>
                  Pending Follow-Ups ({pendingFollowUps.length})
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() =>
                    router.push({
                      pathname: '/schedule-followup',
                      params: {
                        mode: 'create',
                        leadId: String(lead.id),
                        leadName: lead.name,
                      },
                    })
                  }
                >
                  <Text style={styles.sectionActionLink}>+ Add</Text>
                </Pressable>
              </View>

              {pendingFollowUps.length === 0 ? (
                <Text style={styles.emptySectionText}>
                  No pending follow-ups scheduled for this lead.
                </Text>
              ) : (
                <View style={styles.subList}>
                  {pendingFollowUps.map((fu) => (
                    <View key={fu.id} style={styles.subCard}>
                      <Text style={styles.subCardTitle}>
                        Due: {formatDateTime(fu.scheduled_at)}
                      </Text>
                      {fu.notes ? (
                        <Text style={styles.subCardNotes}>{fu.notes}</Text>
                      ) : null}
                      <View style={styles.subCardActions}>
                        <Pressable
                          accessibilityRole="button"
                          onPress={() =>
                            router.push({
                              pathname: '/schedule-followup',
                              params: {
                                mode: 'reschedule',
                                followUpId: String(fu.id),
                                leadId: String(lead.id),
                                leadName: lead.name,
                                initialScheduledAt: fu.scheduled_at,
                                initialNotes: fu.notes,
                              },
                            })
                          }
                          style={styles.miniActionBtn}
                        >
                          <Text style={styles.miniActionBtnText}>
                            Reschedule
                          </Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          disabled={completingFollowUpId === fu.id}
                          onPress={() => handleCompleteFollowUp(fu)}
                          style={styles.miniCompleteBtn}
                        >
                          <Text style={styles.miniCompleteBtnText}>
                            {completingFollowUpId === fu.id
                              ? 'Saving…'
                              : 'Complete'}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ))}
                </View>
              )}
            </View>

            {/* Recent Call History & Call Recordings for This Lead */}
            <View style={styles.sectionCard}>
              <View style={styles.sectionHeaderRow}>
                <Text style={styles.sectionTitle}>
                  Call History &amp; Recordings ({totalCallsCount})
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => router.push('/(tabs)/history')}
                >
                  <Text style={styles.sectionActionLink}>All Calls ›</Text>
                </Pressable>
              </View>

              {recentCalls.length === 0 ? (
                <Text style={styles.emptySectionText}>
                  No calls logged by you for this lead yet.
                </Text>
              ) : (
                <View style={styles.subList}>
                  {recentCalls.map((call) => (
                    <View key={call.id} style={styles.subCard}>
                      <View style={styles.callRowTop}>
                        <Text style={styles.callOutcomeText}>
                          {call.outcome_label_snapshot ||
                            call.outcome_code_snapshot}
                        </Text>
                        <Text style={styles.callDurationText}>
                          {formatDurationSeconds(call.duration_seconds)}
                        </Text>
                      </View>
                      <Text style={styles.callDateText}>
                        {formatDateTime(call.started_at)}
                      </Text>
                      {call.interested_stream ||
                      (call.interested_institutes && call.interested_institutes.length > 0) ||
                      (call.interested_courses && call.interested_courses.length > 0) ? (
                        <View style={styles.interestedSummaryBox}>
                          {call.interested_stream ? (
                            <Text style={styles.interestedSummaryLine}>
                              <Text style={styles.interestedSummaryLabel}>Stream: </Text>
                              {formatInterestedStreamLabel(
                                call.interested_stream,
                                call.interested_sub_stream
                              )}
                            </Text>
                          ) : null}
                          {call.interested_institutes &&
                          call.interested_institutes.length > 0 ? (
                            <Text style={styles.interestedSummaryLine}>
                              <Text style={styles.interestedSummaryLabel}>Institutes: </Text>
                              {call.interested_institutes.map((i) => i.name).join(', ')}
                            </Text>
                          ) : null}
                          {call.interested_courses &&
                          call.interested_courses.length > 0 ? (
                            <Text style={styles.interestedSummaryLine}>
                              <Text style={styles.interestedSummaryLabel}>Courses: </Text>
                              {call.interested_courses
                                .map((c) => `${c.name} (${c.institute_name})`)
                                .join(', ')}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                      {call.employee_notes ? (
                        <Text style={styles.subCardNotes}>
                          {call.employee_notes}
                        </Text>
                      ) : null}

                      {call.has_recording ? (
                        <CallRecordingPlayer
                          callId={call.id}
                          knownDurationSeconds={
                            call.recording_duration_seconds ??
                            call.duration_seconds
                          }
                          isActive={playingCallId === call.id}
                          onActivate={(cid) => setPlayingCallId(cid)}
                          onDeactivate={(cid) =>
                            setPlayingCallId((prev) =>
                              prev === cid ? null : prev
                            )
                          }
                        />
                      ) : (
                        <View style={styles.noAudioRow}>
                          <Text style={styles.noAudioText}>
                            No call recording synced
                          </Text>
                          <Pressable
                            accessibilityRole="button"
                            disabled={attachingCallId !== null}
                            onPress={() => void handleAttachRecording(call)}
                            style={({ pressed }) => [
                              styles.attachAudioMiniBtn,
                              pressed && styles.buttonPressed,
                            ]}
                          >
                            <Text style={styles.attachAudioMiniBtnText}>
                              {attachingCallId === call.id
                                ? 'Uploading…'
                                : '+ Attach Audio'}
                            </Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  ))}

                  {callsHasMore ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={loadingMoreCalls}
                      onPress={() => void handleLoadMoreCalls()}
                      style={({ pressed }) => [
                        styles.loadMoreCallsBtn,
                        pressed && styles.buttonPressed,
                      ]}
                    >
                      {loadingMoreCalls ? (
                        <ActivityIndicator size="small" color={colors.primary} />
                      ) : (
                        <Text style={styles.loadMoreCallsBtnText}>
                          Load Older Calls
                        </Text>
                      )}
                    </Pressable>
                  ) : null}
                </View>
              )}
            </View>

            {/* Contact & Course Information */}
            <View style={styles.sectionCard}>
              <Text style={styles.sectionTitle}>Student Profile &amp; Academic Details</Text>
              <DetailField
                label="Primary Phone"
                value={lead.phone}
                colors={colors}
              />
              <DetailField
                label="Alternate Phone"
                value={lead.alternate_phone || 'Not provided'}
                colors={colors}
              />
              <DetailField
                label="Email Address"
                value={lead.email || 'Not provided'}
                colors={colors}
              />
              <DetailField
                label="Father's Name"
                value={lead.father_name || 'Not provided'}
                colors={colors}
              />
              <DetailField
                label="Mother's Name"
                value={lead.mother_name || 'Not provided'}
                colors={colors}
              />
              <DetailField
                label="Gender"
                value={lead.gender || 'Not specified'}
                colors={colors}
              />
              <DetailField
                label="School"
                value={lead.school || 'Not provided'}
                colors={colors}
              />
              <DetailField
                label="Stream in 12th"
                value={lead.stream_12th || 'Not specified'}
                colors={colors}
              />
              <DetailField
                label="Subjects in 12th"
                value={lead.subjects_12th || 'Not specified'}
                colors={colors}
              />
              <DetailField
                label="Course / Service Interest"
                value={lead.course_interest || 'Not specified'}
                colors={colors}
              />
              <DetailField
                label="Address"
                value={lead.address || 'Not provided'}
                colors={colors}
                isLast
              />
            </View>

            {/* Enquiry Details */}
            <View style={styles.sectionCard}>
              <Text style={styles.sectionTitle}>Enquiry Details</Text>
              <Text style={styles.enquiryBody} selectable>
                {lead.enquiry_details?.trim() ||
                  'No additional enquiry details were recorded for this lead.'}
              </Text>
            </View>

            {/* Record Metadata */}
            <View style={styles.sectionCard}>
              <Text style={styles.sectionTitle}>Record Timestamps</Text>
              <DetailField
                label="Lead ID"
                value={`#${lead.id}`}
                colors={colors}
              />
              <DetailField
                label="Lead Source"
                value={lead.is_external ? 'External Lead' : 'CRM Lead'}
                colors={colors}
              />
              <DetailField
                label="Created"
                value={formatDateTime(lead.created_at)}
                colors={colors}
              />
              <DetailField
                label="Last Updated"
                value={formatDateTime(lead.updated_at)}
                colors={colors}
                isLast
              />
            </View>
          </View>
        </ScrollView>
      ) : null}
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
      paddingBottom: 32,
    },
    responsiveContainer: {
      width: '100%',
      alignSelf: 'center',
      gap: 16,
    },
    heroCard: {
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 18,
      borderWidth: 1,
      borderColor: colors.border,
    },
    heroTopRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: 12,
    },
    heroAvatar: {
      width: 48,
      height: 48,
      borderRadius: 24,
      backgroundColor: colors.primaryDark,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    heroAvatarText: {
      fontSize: 17,
      fontWeight: '800',
      color: '#FFFFFF',
    },
    heroTitleCol: {
      flex: 1,
      minWidth: 0,
    },
    leadName: {
      fontSize: 19,
      fontWeight: '800',
      color: colors.text,
    },
    leadPrimaryPhone: {
      fontSize: 15.5,
      fontWeight: '700',
      color: colors.primary,
      marginTop: 4,
      fontVariant: ['tabular-nums'],
    },
    heroBadgesRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 12,
    },
    externalLeadBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: colors.warningSoft,
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 999,
    },
    externalLeadDot: {
      width: 6.5,
      height: 6.5,
      borderRadius: 3.5,
      backgroundColor: colors.warning,
    },
    externalLeadBadgeText: {
      fontSize: 12,
      fontWeight: '800',
      color: colors.warning,
    },
    courseTag: {
      backgroundColor: colors.surfaceMuted,
      paddingHorizontal: 12,
      paddingVertical: 5,
      borderRadius: 8,
    },
    courseTagText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.secondary,
    },
    activityStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: colors.surfaceMuted,
      borderRadius: 12,
      marginTop: 14,
      paddingVertical: 10,
    },
    activityStripItem: {
      flex: 1,
      minWidth: 0,
      alignItems: 'center',
      paddingHorizontal: 4,
    },
    activityStripDivider: {
      width: 1,
      height: 28,
      backgroundColor: colors.border,
    },
    activityStripValue: {
      fontSize: 17,
      fontWeight: '800',
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    activityStripLabel: {
      fontSize: 11.5,
      fontWeight: '600',
      color: colors.muted,
      marginTop: 2,
    },
    callActionsBlock: {
      marginTop: 16,
      gap: 10,
    },
    callButton: {
      backgroundColor: colors.success,
      borderRadius: 12,
      paddingVertical: 14,
      alignItems: 'center',
      justifyContent: 'center',
    },
    callButtonText: {
      color: '#FFFFFF',
      fontSize: 15.5,
      fontWeight: '800',
      letterSpacing: 0.3,
    },
    altCallButton: {
      backgroundColor: colors.successSoft,
      borderRadius: 12,
      paddingVertical: 11,
      alignItems: 'center',
      justifyContent: 'center',
    },
    altCallButtonText: {
      color: colors.success,
      fontSize: 13.5,
      fontWeight: '700',
    },
    workflowActionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 10,
      marginTop: 2,
    },
    workflowPrimaryBtn: {
      flex: 1,
      minWidth: 132,
      backgroundColor: colors.primary,
      borderRadius: 12,
      paddingVertical: 12,
      paddingHorizontal: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    workflowPrimaryBtnText: {
      color: colors.onPrimary,
      fontSize: 13.5,
      fontWeight: '700',
      textAlign: 'center',
    },
    workflowSecondaryBtn: {
      flex: 1,
      minWidth: 132,
      backgroundColor: colors.background,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingVertical: 12,
      paddingHorizontal: 10,
      alignItems: 'center',
      justifyContent: 'center',
    },
    workflowSecondaryBtnText: {
      color: colors.text,
      fontSize: 13.5,
      fontWeight: '700',
      textAlign: 'center',
    },
    sectionCard: {
      backgroundColor: colors.surface,
      borderRadius: 16,
      paddingHorizontal: 16,
      paddingTop: 16,
      paddingBottom: 12,
      borderWidth: 1,
      borderColor: colors.border,
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
      marginBottom: 8,
    },
    sectionTitle: {
      flex: 1,
      minWidth: 0,
      fontSize: 15,
      fontWeight: '700',
      color: colors.text,
      marginBottom: 4,
    },
    sectionActionLink: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.primary,
      flexShrink: 0,
    },
    emptySectionText: {
      fontSize: 13.5,
      color: colors.muted,
      paddingVertical: 6,
    },
    subList: {
      gap: 10,
      marginTop: 4,
    },
    subCard: {
      backgroundColor: colors.background,
      borderRadius: 12,
      padding: 12,
      borderWidth: 1,
      borderColor: colors.border,
    },
    subCardTitle: {
      fontSize: 13.5,
      fontWeight: '700',
      color: colors.text,
    },
    subCardNotes: {
      fontSize: 13,
      color: colors.secondary,
      marginTop: 4,
      lineHeight: 18,
    },
    subCardActions: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
      marginTop: 10,
    },
    miniActionBtn: {
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: 8,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
    },
    miniActionBtnText: {
      fontSize: 12,
      fontWeight: '600',
      color: colors.text,
    },
    miniCompleteBtn: {
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: 8,
      backgroundColor: colors.successSoft,
    },
    miniCompleteBtnText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.success,
    },
    callRowTop: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    callOutcomeText: {
      flex: 1,
      minWidth: 0,
      fontSize: 14,
      fontWeight: '700',
      color: colors.primary,
    },
    callDurationText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.secondary,
      fontVariant: ['tabular-nums'],
      flexShrink: 0,
    },
    callDateText: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 3,
    },
    noAudioRow: {
      marginTop: 10,
      paddingTop: 9,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: colors.border,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 8,
    },
    noAudioText: {
      fontSize: 12,
      color: colors.muted,
      fontWeight: '500',
      flex: 1,
      minWidth: 0,
    },
    attachAudioMiniBtn: {
      paddingHorizontal: 10,
      paddingVertical: 5,
      borderRadius: 8,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      flexShrink: 0,
    },
    attachAudioMiniBtnText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.primary,
    },
    loadMoreCallsBtn: {
      marginTop: 4,
      paddingVertical: 11,
      borderRadius: 10,
      backgroundColor: colors.surfaceMuted,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    loadMoreCallsBtnText: {
      fontSize: 13,
      fontWeight: '700',
      color: colors.primary,
    },
    enquiryBody: {
      fontSize: 14.5,
      lineHeight: 22,
      color: colors.secondary,
      paddingVertical: 8,
    },
    centerState: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 26,
    },
    centerStateTitle: {
      fontSize: 18,
      fontWeight: '700',
      color: colors.text,
      textAlign: 'center',
    },
    centerStateSubtitle: {
      fontSize: 14,
      lineHeight: 20,
      color: colors.muted,
      textAlign: 'center',
      marginTop: 8,
    },
    errorActionsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'center',
      gap: 10,
      marginTop: 18,
    },
    primaryBtn: {
      backgroundColor: colors.primary,
      paddingHorizontal: 18,
      paddingVertical: 11,
      borderRadius: 10,
    },
    primaryBtnText: {
      color: colors.onPrimary,
      fontSize: 14,
      fontWeight: '700',
    },
    secondaryBtn: {
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      paddingHorizontal: 16,
      paddingVertical: 11,
      borderRadius: 10,
    },
    secondaryBtnText: {
      color: colors.text,
      fontSize: 14,
      fontWeight: '600',
    },
    buttonPressed: {
      opacity: 0.84,
    },
    interestedSummaryBox: {
      marginTop: 8,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: colors.accentSoft,
      gap: 3,
    },
    interestedSummaryLine: {
      fontSize: 12,
      lineHeight: 17,
      color: colors.text,
    },
    interestedSummaryLabel: {
      fontWeight: '700',
      color: colors.primary,
    },
  });
