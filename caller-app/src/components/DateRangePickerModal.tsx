import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import type { AppColors } from '../constants/theme.ts';
import { useAppStyles } from '../context/AppThemeContext.tsx';
import {
  addCalendarDays,
  formatCalendarYmd,
  formatShortCalendarYmd,
  getLocalTodayYmd,
  parseCalendarYmd,
  validateCustomDateRange,
} from '../services/performance.ts';

export interface DateRangePickerModalProps {
  visible: boolean;
  initialFrom?: string;
  initialTo?: string;
  maxDateYmd?: string;
  onClose: () => void;
  onConfirm: (range: { dateFrom: string; dateTo: string }) => void;
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const WEEKDAY_HEADERS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function buildMonthGrid(year: number, month: number): (string | null)[] {
  const firstDayWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells: (string | null)[] = [];
  for (let i = 0; i < firstDayWeekday; i += 1) {
    cells.push(null);
  }
  for (let d = 1; d <= daysInMonth; d += 1) {
    cells.push(formatCalendarYmd(year, month, d));
  }
  while (cells.length % 7 !== 0) {
    cells.push(null);
  }
  return cells;
}

export function DateRangePickerModal({
  visible,
  initialFrom,
  initialTo,
  maxDateYmd,
  onClose,
  onConfirm,
}: DateRangePickerModalProps) {
  const styles = useAppStyles(createStyles);

  const resolvedMaxYmd = useMemo(
    () => (parseCalendarYmd(maxDateYmd) ? (maxDateYmd as string) : getLocalTodayYmd()),
    [maxDateYmd]
  );

  const [startYmd, setStartYmd] = useState<string>(resolvedMaxYmd);
  const [endYmd, setEndYmd] = useState<string | null>(resolvedMaxYmd);
  const [viewYear, setViewYear] = useState<number>(() => {
    const p = parseCalendarYmd(resolvedMaxYmd);
    return p ? p.year : new Date().getFullYear();
  });
  const [viewMonth, setViewMonth] = useState<number>(() => {
    const p = parseCalendarYmd(resolvedMaxYmd);
    return p ? p.month : new Date().getMonth() + 1;
  });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    const validInitFrom = parseCalendarYmd(initialFrom)
      ? (initialFrom as string)
      : addCalendarDays(resolvedMaxYmd, -6);
    const validInitTo = parseCalendarYmd(initialTo)
      ? (initialTo as string)
      : resolvedMaxYmd;

    const clampedTo = validInitTo > resolvedMaxYmd ? resolvedMaxYmd : validInitTo;
    const clampedFrom = validInitFrom > clampedTo ? clampedTo : validInitFrom;

    setStartYmd(clampedFrom);
    setEndYmd(clampedTo);
    const anchor = parseCalendarYmd(clampedTo) ?? parseCalendarYmd(resolvedMaxYmd);
    if (anchor) {
      setViewYear(anchor.year);
      setViewMonth(anchor.month);
    }
    setError(null);
  }, [visible, initialFrom, initialTo, resolvedMaxYmd]);

  const maxParsed = parseCalendarYmd(resolvedMaxYmd);
  const canGoNextMonth =
    !maxParsed ||
    viewYear < maxParsed.year ||
    (viewYear === maxParsed.year && viewMonth < maxParsed.month);

  const monthCells = useMemo(
    () => buildMonthGrid(viewYear, viewMonth),
    [viewYear, viewMonth]
  );

  const goPrevMonth = () => {
    if (viewMonth === 1) {
      setViewYear((y) => y - 1);
      setViewMonth(12);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const goNextMonth = () => {
    if (!canGoNextMonth) return;
    if (viewMonth === 12) {
      setViewYear((y) => y + 1);
      setViewMonth(1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const handleTapDay = (ymd: string) => {
    if (ymd > resolvedMaxYmd) return;
    setError(null);

    if (!startYmd || endYmd !== null) {
      // Begin a fresh range selection
      setStartYmd(ymd);
      setEndYmd(null);
      return;
    }

    if (ymd < startYmd) {
      setEndYmd(startYmd);
      setStartYmd(ymd);
    } else {
      setEndYmd(ymd);
    }
  };

  const applyShortcut = (
    kind: 'last_14' | 'last_30' | 'this_month' | 'last_month'
  ) => {
    const todayParsed = parseCalendarYmd(resolvedMaxYmd);
    if (!todayParsed) return;
    let from = resolvedMaxYmd;
    let to = resolvedMaxYmd;

    if (kind === 'last_14') {
      from = addCalendarDays(resolvedMaxYmd, -13);
    } else if (kind === 'last_30') {
      from = addCalendarDays(resolvedMaxYmd, -29);
    } else if (kind === 'this_month') {
      from = formatCalendarYmd(todayParsed.year, todayParsed.month, 1);
      to = resolvedMaxYmd;
    } else {
      const prevMonthYear =
        todayParsed.month === 1 ? todayParsed.year - 1 : todayParsed.year;
      const prevMonth = todayParsed.month === 1 ? 12 : todayParsed.month - 1;
      const prevMonthLastDay = new Date(
        Date.UTC(prevMonthYear, prevMonth, 0)
      ).getUTCDate();
      from = formatCalendarYmd(prevMonthYear, prevMonth, 1);
      to = formatCalendarYmd(prevMonthYear, prevMonth, prevMonthLastDay);
    }

    setStartYmd(from);
    setEndYmd(to);
    const anchor = parseCalendarYmd(to);
    if (anchor) {
      setViewYear(anchor.year);
      setViewMonth(anchor.month);
    }
    setError(null);
  };

  const effectiveTo = endYmd ?? startYmd;
  const validation = validateCustomDateRange(
    startYmd,
    effectiveTo,
    resolvedMaxYmd
  );

  const handleConfirm = () => {
    if (!validation.valid) {
      setError(validation.error || 'Please choose a valid date range.');
      return;
    }
    onConfirm({ dateFrom: startYmd, dateTo: effectiveTo });
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.headerRow}>
            <View>
              <Text style={styles.title}>Custom Date Range</Text>
              <Text style={styles.subtitle}>
                Tap a start date, then an end date (IST)
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close date range picker"
              onPress={onClose}
              style={styles.closeBtn}
            >
              <Text style={styles.closeBtnText}>✕</Text>
            </Pressable>
          </View>

          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.content}
          >
            {/* Selected Range Summary Strip */}
            <View style={styles.selectionStrip}>
              <View style={styles.selectionBox}>
                <Text style={styles.selectionEyebrow}>FROM</Text>
                <Text style={styles.selectionDateText}>
                  {formatShortCalendarYmd(startYmd, true)}
                </Text>
              </View>
              <Text style={styles.selectionArrow}>→</Text>
              <View style={styles.selectionBox}>
                <Text style={styles.selectionEyebrow}>TO</Text>
                <Text style={styles.selectionDateText}>
                  {endYmd
                    ? formatShortCalendarYmd(endYmd, true)
                    : `${formatShortCalendarYmd(startYmd, true)} (1d)`}
                </Text>
              </View>
            </View>

            {/* Quick Custom Shortcuts */}
            <View style={styles.shortcutsRow}>
              {[
                { id: 'last_14', label: 'Last 14 Days' },
                { id: 'last_30', label: 'Last 30 Days' },
                { id: 'this_month', label: 'This Month' },
                { id: 'last_month', label: 'Last Month' },
              ].map((item) => (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  onPress={() =>
                    applyShortcut(
                      item.id as 'last_14' | 'last_30' | 'this_month' | 'last_month'
                    )
                  }
                  style={({ pressed }) => [
                    styles.shortcutPill,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.shortcutPillText}>{item.label}</Text>
                </Pressable>
              ))}
            </View>

            {/* Month Navigation Header */}
            <View style={styles.monthHeaderRow}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Previous month"
                onPress={goPrevMonth}
                style={({ pressed }) => [
                  styles.monthNavBtn,
                  pressed && styles.pressed,
                ]}
              >
                <Text style={styles.monthNavText}>‹</Text>
              </Pressable>

              <Text style={styles.monthTitle}>
                {MONTH_NAMES[viewMonth - 1]} {viewYear}
              </Text>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Next month"
                disabled={!canGoNextMonth}
                onPress={goNextMonth}
                style={({ pressed }) => [
                  styles.monthNavBtn,
                  !canGoNextMonth && styles.monthNavBtnDisabled,
                  pressed && canGoNextMonth && styles.pressed,
                ]}
              >
                <Text
                  style={[
                    styles.monthNavText,
                    !canGoNextMonth && styles.monthNavTextDisabled,
                  ]}
                >
                  ›
                </Text>
              </Pressable>
            </View>

            {/* Weekday Header Row */}
            <View style={styles.weekHeaderRow}>
              {WEEKDAY_HEADERS.map((letter, idx) => (
                <View key={`${letter}-${idx}`} style={styles.dayCellOuter}>
                  <Text style={styles.weekHeaderText}>{letter}</Text>
                </View>
              ))}
            </View>

            {/* Calendar Days Grid */}
            <View style={styles.calendarGrid}>
              {monthCells.map((ymd, index) => {
                if (!ymd) {
                  return <View key={`blank-${index}`} style={styles.dayCellOuter} />;
                }
                const isFuture = ymd > resolvedMaxYmd;
                const isStart = ymd === startYmd;
                const isEnd = ymd === effectiveTo;
                const isEdge = isStart || isEnd;
                const isInRange =
                  !isEdge && ymd > startYmd && ymd < effectiveTo;
                const isToday = ymd === resolvedMaxYmd;
                const dayNumber = Number(ymd.slice(8, 10));

                return (
                  <Pressable
                    key={ymd}
                    accessibilityRole="button"
                    accessibilityLabel={ymd}
                    accessibilityState={{ selected: isEdge, disabled: isFuture }}
                    disabled={isFuture}
                    onPress={() => handleTapDay(ymd)}
                    style={[
                      styles.dayCellOuter,
                      isInRange && styles.dayCellInRange,
                    ]}
                  >
                    <View
                      style={[
                        styles.dayBubble,
                        isEdge && styles.dayBubbleSelected,
                        isToday && !isEdge && styles.dayBubbleToday,
                      ]}
                    >
                      <Text
                        style={[
                          styles.dayText,
                          isFuture && styles.dayTextDisabled,
                          isInRange && styles.dayTextInRange,
                          isEdge && styles.dayTextSelected,
                        ]}
                      >
                        {dayNumber}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>

            {error || (!validation.valid && validation.error) ? (
              <Text style={styles.errorText}>
                {error || validation.error}
              </Text>
            ) : (
              <Text style={styles.helperText}>
                {endYmd === null
                  ? 'Tap another date to set end date, or apply for this single day.'
                  : `${validation.dayCount} ${validation.dayCount === 1 ? 'day' : 'days'} selected`}
              </Text>
            )}
          </ScrollView>

          <View style={styles.footerRow}>
            <Pressable
              accessibilityRole="button"
              onPress={onClose}
              style={({ pressed }) => [
                styles.cancelBtn,
                pressed && styles.pressed,
              ]}
            >
              <Text style={styles.cancelBtnText}>Cancel</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={!validation.valid}
              onPress={handleConfirm}
              style={({ pressed }) => [
                styles.confirmBtn,
                !validation.valid && styles.confirmBtnDisabled,
                pressed && validation.valid && styles.pressed,
              ]}
            >
              <Text style={styles.confirmBtnText}>Apply Filter</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const createStyles = (colors: AppColors) =>
  StyleSheet.create({
    backdrop: {
      flex: 1,
      backgroundColor: 'rgba(8, 18, 30, 0.62)',
      justifyContent: 'flex-end',
    },
    sheet: {
      backgroundColor: colors.surface,
      borderTopLeftRadius: 24,
      borderTopRightRadius: 24,
      maxHeight: '90%',
      borderTopWidth: 1,
      borderColor: colors.border,
    },
    headerRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: 18,
      paddingVertical: 14,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    title: {
      fontSize: 17,
      fontWeight: '800',
      color: colors.text,
    },
    subtitle: {
      fontSize: 12,
      color: colors.muted,
      marginTop: 2,
    },
    closeBtn: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.surfaceMuted,
    },
    closeBtnText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.secondary,
    },
    content: {
      paddingHorizontal: 18,
      paddingVertical: 14,
      gap: 12,
    },
    selectionStrip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: colors.surfaceMuted,
      borderRadius: 14,
      padding: 10,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    selectionBox: {
      flex: 1,
      minWidth: 0,
      backgroundColor: colors.surface,
      borderRadius: 10,
      paddingHorizontal: 10,
      paddingVertical: 8,
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    selectionEyebrow: {
      fontSize: 10,
      fontWeight: '800',
      color: colors.muted,
      letterSpacing: 0.5,
    },
    selectionDateText: {
      fontSize: 13.5,
      fontWeight: '800',
      color: colors.text,
      marginTop: 2,
    },
    selectionArrow: {
      fontSize: 16,
      fontWeight: '800',
      color: colors.primary,
    },
    shortcutsRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 7,
    },
    shortcutPill: {
      backgroundColor: colors.accentSoft,
      paddingHorizontal: 11,
      paddingVertical: 6,
      borderRadius: 999,
    },
    shortcutPillText: {
      fontSize: 12,
      fontWeight: '700',
      color: colors.primary,
    },
    monthHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginTop: 2,
    },
    monthNavBtn: {
      width: 36,
      height: 36,
      borderRadius: 12,
      backgroundColor: colors.surfaceMuted,
      alignItems: 'center',
      justifyContent: 'center',
      borderWidth: 1,
      borderColor: colors.borderSubtle,
    },
    monthNavBtnDisabled: {
      opacity: 0.4,
    },
    monthNavText: {
      fontSize: 20,
      fontWeight: '700',
      color: colors.text,
      lineHeight: 22,
    },
    monthNavTextDisabled: {
      color: colors.muted,
    },
    monthTitle: {
      fontSize: 15.5,
      fontWeight: '800',
      color: colors.text,
    },
    weekHeaderRow: {
      flexDirection: 'row',
      marginTop: 2,
    },
    weekHeaderText: {
      fontSize: 11.5,
      fontWeight: '700',
      color: colors.muted,
      textAlign: 'center',
    },
    calendarGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      rowGap: 4,
    },
    dayCellOuter: {
      width: '14.2857%',
      height: 38,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dayCellInRange: {
      backgroundColor: colors.accentSoft,
    },
    dayBubble: {
      width: 34,
      height: 34,
      borderRadius: 17,
      alignItems: 'center',
      justifyContent: 'center',
    },
    dayBubbleSelected: {
      backgroundColor: colors.primary,
    },
    dayBubbleToday: {
      borderWidth: 1.5,
      borderColor: colors.primary,
    },
    dayText: {
      fontSize: 13.5,
      fontWeight: '600',
      color: colors.text,
      fontVariant: ['tabular-nums'],
    },
    dayTextInRange: {
      color: colors.primary,
      fontWeight: '700',
    },
    dayTextSelected: {
      color: colors.onPrimary,
      fontWeight: '800',
    },
    dayTextDisabled: {
      color: colors.disabled,
      opacity: 0.45,
    },
    helperText: {
      fontSize: 12.5,
      fontWeight: '600',
      color: colors.muted,
      textAlign: 'center',
    },
    errorText: {
      fontSize: 12.5,
      fontWeight: '700',
      color: colors.danger,
      textAlign: 'center',
    },
    footerRow: {
      flexDirection: 'row',
      gap: 10,
      paddingHorizontal: 18,
      paddingVertical: 14,
      borderTopWidth: 1,
      borderTopColor: colors.border,
    },
    cancelBtn: {
      flex: 1,
      paddingVertical: 13,
      borderRadius: 13,
      borderWidth: 1,
      borderColor: colors.border,
      alignItems: 'center',
      justifyContent: 'center',
    },
    cancelBtnText: {
      fontSize: 14,
      fontWeight: '700',
      color: colors.text,
    },
    confirmBtn: {
      flex: 1.5,
      paddingVertical: 13,
      borderRadius: 13,
      backgroundColor: colors.primary,
      alignItems: 'center',
      justifyContent: 'center',
    },
    confirmBtnDisabled: {
      opacity: 0.5,
    },
    confirmBtnText: {
      fontSize: 14,
      fontWeight: '800',
      color: colors.onPrimary,
    },
    pressed: {
      opacity: 0.78,
    },
  });
