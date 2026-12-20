// "✨ What's new" — one note per new feature, shown once to the people it's for (pop-up in the CRM,
// the artist/social app and the link page). ADD A NOTE FOR EVERY NEW FEATURE, newest LAST, with the
// next `n`. Keep it short and in plain words; never client names or money for non-admins.
//   for: "admin" (admin logins), "manager" (manager/staff logins), "artist" (artists & support team:
//        app + link page), "social" (social media team: app + link page)
// Notes older than 30 days are not popped up any more (still listed under "All updates").
module.exports = [
  { n: 1, date: "2026-12-17", for: ["admin"], title: "📋 Copy a quote from your laptop",
    body: "Quotation → “📋 Copy quote & mark as quoted” copies the quote and marks the lead quoted — paste it into WhatsApp Web, email or anywhere." },
  { n: 2, date: "2026-12-17", for: ["admin"], title: "👤 Profile stays open after Save",
    body: "Saving a team member's profile keeps it open on the same tab. Setting a new password opens the login message (with the 1-minute app tour) ready for WhatsApp." },
  { n: 3, date: "2026-12-17", for: ["admin", "manager"], title: "🚫 “No travel needed” is locked once travel is planned",
    body: "If an event already has journeys or tickets, the button is greyed out. Remove the journeys in Manage travel first." },
  { n: 4, date: "2026-12-17", for: ["artist", "social", "manager"], title: "👤 My Profile",
    body: "Your details, travel needs, bank, ID cards and login are in one place: 👤 My Profile in the app, or the 👤 Details tab on your link page. Please keep them up to date, and change your password if you were sent one." },
  { n: 5, date: "2026-12-17", for: ["artist", "social"], title: "🎬 A 1-minute tour of the app",
    body: "New to the app? Watch the quick tour: togetheroutloud.in/team-app-tour", link: "/team-app-tour" },
  { n: 6, date: "2026-12-17", for: ["admin"], title: "✏️ Edit blocked dates",
    body: "Blocked dates now have an ✏️ Edit button — change the dates or the reason without removing and adding again." },
  { n: 7, date: "2026-12-19", for: ["admin", "manager"], title: "📣 Tell the team when an event is cancelled",
    body: "Cancelling an event with a line-up now opens a message for the whole team — send it in their app (with a notification and email), on WhatsApp one by one, or copy it for the team's WhatsApp group. It's also under 📣 Tell the team on any cancelled event." },
  { n: 8, date: "2026-12-19", for: ["admin"], title: "📜 Refunds follow the contract",
    body: "When you cancel an event that has taken money, the refund is filled in as per the contract: client cancels → you keep the fee (and see any balance still owed); we cancel → full refund. You can still change it before saving." },
  { n: 9, date: "2026-12-19", for: ["admin"], title: "💰 Local and outstation fees on registration",
    body: "Artists and support team joining through the registration link now give a local and an outstation fee. Review registration fills them in as the agreed fees — change them before approving if needed." },
  { n: 10, date: "2026-12-19", for: ["admin"], title: "💼 Employees: local and outstation per-event pay",
    body: "“Per event only” and “Monthly + per event” now take a local and an outstation amount (Review registration, Add a person, 💼 Salary & access). Leave outstation blank to pay the same. The right one is suggested as their fee when you put them on an event." },
  { n: 11, date: "2026-12-20", for: ["admin", "manager"], title: "🛠 Add support crew to any event",
    body: "Support crew and employees no longer count towards the band size, so you can add a videographer or sound engineer even when the band is full. The client's quote doesn't change." },
  { n: 12, date: "2026-12-20", for: ["admin", "manager"], title: "🎤 Tidier Team tab in events",
    body: "Everyone on the event is now in one Lineup list, with how many have accepted. Below it, “Add people” has a drop-down each for Artists, Support team and Employees; filter artists by instrument or search. Someone who declined no longer takes up a place in the band." },
  { n: 13, date: "2026-12-20", for: ["admin", "manager"], title: "🌍 Country codes on phone numbers",
    body: "Every phone box now has a country picker in front, set to India +91. Pick another country or type + and the code, and WhatsApp opens the right number. Numbers already saved are unchanged." },
  { n: 14, date: "2026-12-20", for: ["admin"], title: "🧭 Quicker buttons in travel",
    body: "The travel plan window now has “Send IDs & travel details to client”. Travel Desk and the travel plan window also have “Open event”, which takes you straight to the event window." },
  { n: 15, date: "2026-12-20", for: ["manager"], title: "🧭 Open the event from travel",
    body: "Travel Desk and the travel plan window now have “Open event”, which takes you straight to the event window." },
];
