export function didPairingScopeChange(
  previousPairingId: string | null,
  nextPairingId: string,
): boolean {
  return previousPairingId !== null && previousPairingId !== nextPairingId;
}

export function retainSetupPairingLink(
  retainedLink: string,
  availableLink: string,
): string {
  return retainedLink.trim() || availableLink.trim();
}
