export function getAgeGroupFromTeamCode(teamCode: string): string {
    const match = /^g(\d{2})/i.exec(teamCode.trim());
    return match ? match[1] : "Unknown";
  }