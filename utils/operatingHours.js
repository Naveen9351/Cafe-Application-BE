const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parseTimeToMinutes(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().toUpperCase();
  const match12 = cleaned.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/);
  if (match12) {
    let hours = Number(match12[1]);
    const mins = Number(match12[2]);
    const meridiem = match12[3];
    if (hours < 1 || hours > 12 || mins < 0 || mins > 59) return null;
    if (meridiem === 'AM') {
      if (hours === 12) hours = 0;
    } else if (meridiem === 'PM') {
      if (hours !== 12) hours += 12;
    }
    return hours * 60 + mins;
  }

  const match24 = cleaned.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    const hours = Number(match24[1]);
    const mins = Number(match24[2]);
    if (hours < 0 || hours > 23 || mins < 0 || mins > 59) return null;
    return hours * 60 + mins;
  }
  return null;
}

function getIstClock(now = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = formatter.formatToParts(now);
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  let hour = Number(map.hour || 0);
  if (hour === 24) hour = 0;
  const minute = Number(map.minute || 0);
  return {
    weekday: map.weekday || WEEKDAYS[now.getDay()],
    minutes: hour * 60 + minute
  };
}

function findPreviousWeekday(weekday) {
  const idx = WEEKDAYS.findIndex(d => d.toLowerCase() === String(weekday || '').toLowerCase());
  if (idx === -1) return null;
  return WEEKDAYS[(idx + 6) % 7];
}

function findNextOpenSchedule(operatingHours, currentWeekday) {
  const idx = WEEKDAYS.findIndex(d => d.toLowerCase() === String(currentWeekday || '').toLowerCase());
  if (idx === -1) return null;
  for (let offset = 1; offset <= 7; offset++) {
    const candidateDay = WEEKDAYS[(idx + offset) % 7];
    const entry = operatingHours.find(
      h => h && String(h.day || '').trim().toLowerCase() === candidateDay.toLowerCase()
    );
    if (entry && entry.enabled !== false) {
      return {
        day: entry.day || candidateDay,
        open: entry.open || '',
        close: entry.close || '',
        isTomorrow: offset === 1
      };
    }
  }
  return null;
}

function evaluateOperatingStatus(operatingHours, now = new Date()) {
  if (!Array.isArray(operatingHours) || operatingHours.length === 0) {
    return { isClosed: false };
  }

  const { weekday, minutes } = getIstClock(now);
  const todayEntry = operatingHours.find(
    h => h && String(h.day || '').trim().toLowerCase() === weekday.toLowerCase()
  );

  if (!todayEntry) {
    return { isClosed: false };
  }

  // Check if yesterday had an overnight open window extending into early morning today
  const prevDayName = findPreviousWeekday(todayEntry.day || weekday);
  const prevEntry = prevDayName
    ? operatingHours.find(h => h && String(h.day || '').trim().toLowerCase() === prevDayName.toLowerCase())
    : null;
  if (prevEntry && prevEntry.enabled !== false) {
    const prevOpen = parseTimeToMinutes(prevEntry.open);
    const prevClose = parseTimeToMinutes(prevEntry.close);
    if (prevOpen !== null && prevClose !== null && prevClose < prevOpen && minutes < prevClose) {
      return { isClosed: false };
    }
  }

  if (todayEntry.enabled === false) {
    const nextOpen = findNextOpenSchedule(operatingHours, weekday);
    return {
      isClosed: true,
      reason: 'closed_today',
      day: todayEntry.day || weekday,
      nextOpen,
      message: `We're closed on ${todayEntry.day || weekday}s. Thank you for stopping by — we look forward to serving you soon!`
    };
  }

  const openMins = parseTimeToMinutes(todayEntry.open);
  const closeMins = parseTimeToMinutes(todayEntry.close);
  if (openMins !== null && closeMins !== null && openMins !== closeMins) {
    const isWithinHours = closeMins > openMins
      ? minutes >= openMins && minutes < closeMins
      : minutes >= openMins || minutes < closeMins;

    if (!isWithinHours) {
      const opensLaterToday = closeMins > openMins && minutes < openMins;
      const nextOpen = opensLaterToday
        ? { day: todayEntry.day || weekday, open: todayEntry.open, close: todayEntry.close, isToday: true }
        : findNextOpenSchedule(operatingHours, weekday);
      return {
        isClosed: true,
        reason: 'outside_hours',
        day: todayEntry.day || weekday,
        open: todayEntry.open,
        close: todayEntry.close,
        nextOpen,
        message: `Our kitchen & counter are closed right now. Today's (${todayEntry.day || weekday}) hours are ${todayEntry.open} – ${todayEntry.close}.`
      };
    }
  }

  return { isClosed: false };
}

module.exports = {
  parseTimeToMinutes,
  getIstClock,
  evaluateOperatingStatus
};
