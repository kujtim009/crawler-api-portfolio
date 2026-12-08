const optimizationFeatures = [
  'OptimizationHints',
  'OptimizationHintsFetching',
  'OptimizationGuideModelDownloading',
  'OptimizationTargetPrediction',
];

/** Merge feature switches so a later argument cannot replace earlier disables. */
export function browserBackgroundArgs(args: string[]): string[] {
  const prefix = '--disable-features=';
  const features = new Set(optimizationFeatures);
  for (const arg of args) {
    if (arg.startsWith(prefix)) {
      for (const feature of arg.slice(prefix.length).split(',')) features.add(feature);
    }
  }
  return [...new Set([
    ...args.filter(arg => !arg.startsWith(prefix)),
    '--disable-background-networking',
    '--disable-component-update',
    prefix + [...features].join(','),
  ])];
}

export function blockedBrowserBackgroundHost(hostname: string): boolean {
  return hostname.toLowerCase().replace(/\.+$/, '') === 'optimizationguide-pa.googleapis.com';
}
