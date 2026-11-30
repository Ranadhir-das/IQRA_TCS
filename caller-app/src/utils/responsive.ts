import { useWindowDimensions } from 'react-native';

export interface ResponsiveMetrics {
  width: number;
  height: number;
  isCompact: boolean;
  isStandard: boolean;
  isLargePhone: boolean;
  isTablet: boolean;
  horizontalPadding: number;
  cardPadding: number;
  contentMaxWidth: number;
  gridGap: number;
  twoColBasis: `${number}%`;
  scaleFont: (size: number) => number;
}

/**
 * Provides responsive layout metrics across all Android & iOS phone screen sizes:
 * - Compact phones (< 360dp width)
 * - Standard phones (360dp – 399dp width)
 * - Large phones (400dp – 599dp width)
 * - Foldables & tablets (>= 600dp width)
 */
export function useResponsiveLayout(): ResponsiveMetrics {
  const { width, height } = useWindowDimensions();

  const isCompact = width < 360;
  const isTablet = width >= 600;
  const isLargePhone = width >= 400 && width < 600;
  const isStandard = !isCompact && !isLargePhone && !isTablet;

  const horizontalPadding = isCompact ? 14 : isTablet ? 28 : 18;
  const cardPadding = isCompact ? 14 : isTablet ? 22 : 16;
  const contentMaxWidth = isTablet ? 640 : 540;
  const gridGap = isCompact ? 8 : 12;
  const twoColBasis: `${number}%` = isCompact ? '100%' : '47%';

  const scaleFont = (size: number): number => {
    if (isCompact) {
      return Math.max(11, Math.round((size * 0.93) * 2) / 2);
    }
    if (isTablet) {
      return Math.round((size * 1.05) * 2) / 2;
    }
    return size;
  };

  return {
    width,
    height,
    isCompact,
    isStandard,
    isLargePhone,
    isTablet,
    horizontalPadding,
    cardPadding,
    contentMaxWidth,
    gridGap,
    twoColBasis,
    scaleFont,
  };
}
