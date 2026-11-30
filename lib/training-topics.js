// Training content, embedded in code. Topics live on five shelves
// (categories) — safety is one shelf, not the whole library
// (Eric, 2026-11-29). Every topic names its shelf in `category`;
// a topic without one falls back to 'rules' in the grouping helper.
const CATEGORIES = [
  { key: 'life', label: 'Mind, Body & Life', hint: 'A peaceful home · a healthy body · a healthy mind · sleep & fatigue' },
  { key: 'driving', label: 'Driving', hint: 'Defensive driving · bad weather · following distance · speed' },
  { key: 'truck', label: 'The Truck', hint: 'Pre-trip inspection · tires & brakes · how the truck works' },
  { key: 'selfcare', label: 'Self Maintenance', hint: 'Daily checks · simple roadside fixes · what never to touch' },
  { key: 'rules', label: 'Rules & Required', hint: 'HOS · accident steps · drug policy — completion records are audit evidence' },
];

// Group topics by shelf, in shelf order. Returns
// [{ key, label, hint, topics: [...] }] with every shelf present.
function groupByCategory(topics) {
  return CATEGORIES.map((c) => ({
    key: c.key, label: c.label, hint: c.hint,
    topics: (topics || []).filter((t) => (t.category || 'rules') === c.key),
  }));
}
// Source of the wording: ~/workspace/safety-training/topic-01/ —
// script-and-slides.md, knowledge-checks.md, acknowledgment.md.
// The audio narration files live in the repo at
// public/audio/training/ (served by express.static in server.js),
// named screen-1.mp3 … screen-8.mp3 for topic-01,
// t2-screen-1.mp3 … t2-screen-8.mp3 for topic-02,
// t3-screen-*.mp3 for topic-03, t4-screen-*.mp3 for topic-04.
//
// Check answers are verified BOTH in the player (for instant feedback
// and the try-again flow) and again on the server at completion time
// (routes/training.js calls checkAnswers) — a record is only marked
// completed when the server agrees every check is right.

const TOPICS = [
  {
    id: 'topic-01',
    category: 'life',
    title: 'Safety Begins at Home',
    subtitle: 'Topic 1 · It starts before you turn the key',
    audioBase: '/audio/training/',
    screens: [
      {
        headline: 'SAFETY BEGINS AT HOME',
        lines: [
          'Welcome to S&L Safety Training',
          'Topic 1: It starts before you turn the key',
        ],
        audio: 'screen-1.mp3',
        narration: "Welcome to S&L Trucking safety training. This is Topic One: Safety Begins at Home. Most safety talks start at the truck — the inspection, the road, the load. This one starts earlier. It starts at your house, before you ever turn the key. Because the way your day begins at home follows you into the cab. In the next few minutes, we will talk about your head, your rest, and your family — and why they matter more to your safety than anything on a checklist. Take your time. Listen to each screen, then tap next.",
      },
      {
        headline: 'A CLEAR HEAD DRIVES SAFE',
        lines: [
          'A peaceful home gives you a clear head',
          'A clear head keeps you safe',
        ],
        audio: 'screen-2.mp3',
        narration: "Here is the heart of it. A peaceful home gives you a clear head. And a clear head is what keeps you safe. Driving a loaded container truck takes full attention — mirrors, traffic, the weight behind you, the car that might cut in. If your mind is somewhere else, your eyes can be on the road and you still will not see what matters. You cannot park your thoughts in a lot and pick them up later. Whatever is on your mind rides with you. So we start the day settled — because a settled driver is a safe driver.",
      },
      {
        headline: "DON'T CARRY THE FIGHT",
        lines: [
          'Settle small things before you leave',
          'An argument in your head is a distraction on the road',
        ],
        audio: 'screen-3.mp3',
        narration: "Everybody has hard mornings. A bill, a worry, a disagreement with your wife or your kids. That is life, and nobody is asking you to be perfect. But settle the small things before you leave. Say the sorry. Make the quick call. Do not carry an argument onto the road. When you replay a fight in your head at sixty-five miles an hour, you are not really driving — the truck is just moving. If something big is on your mind and you cannot settle it, tell the company before you roll. A short talk now is always better than a long report later.",
      },
      {
        headline: 'YOUR FAMILY IS WAITING',
        lines: [
          'Finishing the day = coming home safe',
          'Not just finishing the load',
        ],
        audio: 'screen-4.mp3',
        narration: "Remember why the day ends. Your family is waiting for you. Finishing the day does not just mean finishing the load. It means coming home safe, walking through your own door, every single day. That is the real delivery. No container, no appointment, no schedule is worth more than that. When a moment on the road asks you to choose — hurry, or safe — picture who is waiting at home. That picture will make the right choice for you. Drive like somebody's whole world is in that cab. Because to your family, it is.",
      },
      {
        headline: 'REST IS SAFETY EQUIPMENT',
        lines: [
          'Sleep protects you like a seat belt does',
          'Tired? Stop somewhere safe and rest',
        ],
        audio: 'screen-5.mp3',
        narration: "You would never drive with bad brakes. So do not drive on bad rest. Sleep is safety equipment — just like your seat belt, just like your brakes. It works before anything goes wrong. Drowsy driving is as dangerous as drunk driving. Your eyes close for two seconds, and a loaded truck travels the length of a football field with nobody driving it. If you are fighting sleep, stop somewhere safe and rest. That is not weakness. That is professional. And know your hours: eleven hours of driving after ten hours off, inside a fourteen-hour window. Rest is part of the job — plan it like part of the job.",
      },
      {
        headline: 'STAY CALM. STAY PROFESSIONAL.',
        lines: [
          'Traffic and delays are part of this work',
          'Anger behind the wheel ends careers',
        ],
        audio: 'screen-6.mp3',
        narration: "Some days the road tests you. Traffic is stopped. The port is backed up. A car cuts you off and does not even look. Your blood pressure is your business — do not let a stranger set it. Stay calm. Traffic, waiting, and port delays are part of this work. They are not personal, and they are not worth your license, your job, or your life. Anger behind the wheel ends careers. Breathe. Slow down. Let the moment pass. The driver who stays calm is the driver who gets home — and the driver everybody at the port and the customer remembers as a professional.",
      },
      {
        headline: 'SPEAK UP EARLY',
        lines: [
          "A job that can't be done safely — say so",
          'That is what a professional does',
        ],
        audio: 'screen-7.mp3',
        narration: "Speaking up is part of safety, too. If a job cannot be done safely — or cannot be done legally inside your hours — say so, and say it early. That is not complaining. That is what a professional does. The schedule can change. Your log never should. Never edit your ELD records to make a load fit. Tell dispatch early, and the plan gets fixed on paper — not on the road, and not after something goes wrong. And look out for each other. If you see a risk to another driver, tell them. We are a small company. We watch each other's backs.",
      },
      {
        headline: 'HOME EVERY DAY',
        lines: [
          'The company schedules work so you get home daily',
          'Your part: a clear head and professional driving',
        ],
        audio: 'screen-8.mp3',
        narration: "We end with a promise — from the company to you. S&L schedules the work so you can get home every day. Home to your family, home to your own bed. That is how this company runs, and it is not changing. Your part is simple: bring a clear head, get your rest, stay calm, and speak up early. You are the face of S&L Trucking. At the port and at the customer, how you act is who we are. Take pride in it. Now complete the two short checks that follow, sign your name, and you are done. Thank you — and get home safe.",
      },
    ],
    match: {
      instruction: 'Tap a situation on the left, then tap what a professional does on the right. Match all 4 pairs.',
      left: [
        'An argument at home is still on your mind',
        'You are fighting sleep behind the wheel',
        'A load cannot be finished safely in your hours',
        'The port is backed up and you are stuck waiting',
      ],
      right: [
        'Stay calm — delays are part of the job',
        'Speak up to dispatch early — the schedule changes, not the log',
        "Settle it before you roll — don't carry it onto the road",
        'Stop somewhere safe and rest — sleep is safety equipment',
      ],
      // pairs[leftIndex] = rightIndex
      pairs: [2, 3, 1, 0],
      // why[leftIndex] = one-line explanation shown once the pair locks in
      why: [
        'A fight in your head is a distraction on the road.',
        'Drowsy driving is as dangerous as drunk driving. Rest first.',
        'Say it early. Never edit the ELD to make a load fit.',
        'Anger behind the wheel ends careers. Let the moment pass.',
      ],
    },
    mcq: [
      {
        q: 'What is the main idea of "Safety Begins at Home"?',
        options: [
          'Check your truck before every trip',
          'A calm, settled start at home gives you a clear head — and a clear head drives safe',
          'Always leave home one hour early',
          'Keep your phone off at home',
        ],
        correct: 1,
        why: 'The truck check matters, but this topic is about your mind: what is on your mind rides with you into the cab.',
      },
      {
        q: 'You argued with your family this morning, and your head is still in the fight as you start your shift. What should you do?',
        options: [
          'Drive anyway — the road will clear your head',
          'Call dispatch and quit for the day',
          'Take a few minutes to settle it — a quick call or a sorry — before you roll; if it is something big, tell the company before you start',
          'Turn the radio up loud so you stop thinking about it',
        ],
        correct: 2,
        why: 'Settle small things before you leave. Replaying a fight at highway speed means you are not really driving.',
      },
      {
        q: 'Dispatch gives you a load that cannot be finished safely and legally inside your hours. What is the professional move?',
        options: [
          'Run it and fix the log later',
          'Refuse and say nothing',
          'Drive faster to beat the clock',
          'Speak up early — tell dispatch so the schedule changes, not your safety and not your log',
        ],
        correct: 3,
        why: 'Speaking up early is what a professional does. The plan gets fixed on paper, never by editing the ELD.',
      },
    ],
    acknowledgment: 'I confirm that I listened to the Safety Training Topic 1: Safety Begins at Home, completed the knowledge checks, and understood the content — including settling things at home before I roll, treating rest as safety equipment, staying calm behind the wheel, and speaking up early when a job cannot be done safely or legally in my hours.',
  },
  {
    id: 'topic-02',
    category: 'life',
    title: 'Sleep Well, Drive Awake',
    subtitle: 'Topic 2 · Fatigue is a safety problem, not a weakness',
    audioBase: '/audio/training/',
    screens: [
      {
        headline: 'TIRED IS NOT TOUGH',
        lines: [
          'Fatigue slows your brain like alcohol does',
          'Real strength is knowing when to rest',
        ],
        audio: 't2-screen-1.mp3',
        narration: "Welcome back. This is Topic Two: Sleep Well, Drive Awake. Out on the road, some drivers brag about running on no sleep — like tired is tough. It is not. It is dangerous. Being awake for eighteen hours slows your brain the same way drinking does. Your reactions get slow. Your judgment gets poor. And the worst part: you are the last one to know how impaired you are. In this topic we talk honestly about fatigue — the warning signs, the traps, and what a professional does about them. Fatigue is a safety problem, not a weakness. Treating it that way is what keeps you alive.",
      },
      {
        headline: 'KNOW THE WARNING SIGNS',
        lines: [
          'Your body warns you before it shuts down',
          'Learn your own signs — and believe them',
        ],
        audio: 't2-screen-2.mp3',
        narration: "Your body warns you before it shuts down. Learn your warning signs. Yawning again and again. Heavy eyelids, blinking hard, eyes that burn. Drifting toward the rumble strip. Missing an exit you know well. And the scary one: you cannot remember the last few miles. That means your brain was already checking out while the truck kept moving. Every driver has signs — yours might be a sore neck, or silence when you are usually singing along. Know them. And when they show up, believe them. They are not the start of being tired. They are the last warnings before your body takes over.",
      },
      {
        headline: 'THE MICROSLEEP TRAP',
        lines: [
          'Eyes closed for seconds at highway speed',
          'That is a football field with nobody driving',
        ],
        audio: 't2-screen-3.mp3',
        narration: "Now the trap itself: microsleep. When you are truly tired, your brain forces sleep in short bursts — three, four, five seconds at a time — whether you agree or not. You cannot willpower your way out of it. Do the math. At sixty-five miles an hour, your truck covers about ninety-five feet every second. A four-second microsleep is three hundred eighty feet — more than a football field — with nobody driving. No warning, no braking, no steering. That is how tired drivers die on straight, dry, empty roads. Microsleep is not a mistake you make. It is what an exhausted body does. The only way to beat it is to never let yourself get there.",
      },
      {
        headline: 'SLEEP IS THE ONLY CURE',
        lines: [
          'Coffee, cold air, and loud music only mask it',
          'Nothing replaces sleep — nothing',
        ],
        audio: 't2-screen-4.mp3',
        narration: "So what actually works? Only one thing: sleep. Everything else is a mask. Coffee helps for a little while, then the tired comes back heavier. Cold air on your face feels good for two minutes. Loud music, energy drinks, slapping your cheeks — masks, all of them. They hide the signs without fixing the brain. That is what makes them dangerous: you feel better while you are just as impaired. There is no supplement, no trick, no tough-guy method that replaces sleep. Professionals know this. When the body needs sleep, the professional answer is to give it sleep — safely parked, before the road decides for you.",
      },
      {
        headline: 'THE POWER NAP, DONE RIGHT',
        lines: [
          'Twenty to thirty minutes, somewhere safe and legal',
          'Then walk, stretch, and let yourself wake up',
        ],
        audio: 't2-screen-5.mp3',
        narration: "If you catch the warning signs early, a power nap can save your shift — and maybe your life. Here is how to do it right. Get off the road to a safe, legal place to park: a rest area, a truck stop, the yard. Never the shoulder. Set an alarm for twenty to thirty minutes. That length matters — shorter does not help much, and much longer drops you into deep sleep and you wake up groggy. When the alarm rings, get out, walk around the truck, stretch, get some light in your eyes. Give yourself a few minutes before you roll. A short nap done right buys you real alertness. Guessing you can push through buys you nothing.",
      },
      {
        headline: 'COFFEE: USE IT HONESTLY',
        lines: [
          'Coffee takes about thirty minutes to kick in',
          'Drink it before the nap — wake up with both working',
        ],
        audio: 't2-screen-6.mp3',
        narration: "Coffee is a tool. Use it honestly. It takes about thirty minutes for caffeine to really kick in. So here is the professional trick drivers call the coffee nap: drink your coffee, then nap right away for twenty to thirty minutes. You wake up just as the caffeine starts working — the nap and the coffee together are stronger than either one alone. But respect the other side of caffeine: it stays in your system for hours. Coffee late in your shift will steal the sleep you need when you get home. Energy drinks are not a plan — they are sugar and caffeine that crash you later. Use coffee like a tool, early and on purpose.",
      },
      {
        headline: 'PROTECT YOUR SLEEP AT HOME',
        lines: [
          'Seven to nine hours — dark, cool, and quiet',
          'Your phone sleeps in another room',
        ],
        audio: 't2-screen-7.mp3',
        narration: "The real fix happens at home, the night before. Adults need seven to nine hours of sleep — not six, not 'I am used to it.' Nobody gets used to it; they just get used to feeling bad. Make your room dark, cool, and quiet. Blackout curtains help if you sleep in daylight. Keep a regular schedule, even on days off, so your body knows when sleep comes. And put the phone in another room — scrolling in bed steals the deep sleep that does the repairs. One more thing: if you snore loudly, wake up with headaches, or your wife says you stop breathing at night, tell your doctor. Sleep apnea is common in drivers, it is treatable, and untreated it endangers your life and your medical card.",
      },
      {
        headline: 'WHEN TO SAY NO',
        lines: [
          'Too tired to stay awake = not fit to drive',
          'No load is worth a life — call it in early',
        ],
        audio: 't2-screen-8.mp3',
        narration: "We end where every safety topic ends: your call. If you cannot stay awake, you are not fit to drive. That is not an opinion — it is the same as driving with failed brakes. Stop somewhere safe and call dispatch or the owner, and call early, while it is still a schedule problem and not an emergency. Nobody at S&L will punish a driver for parking a truck to sleep. The load will still be there when you wake up. Your family needs you to be there too. Sleep well, drive awake, and come home every day. Now finish the two short checks, sign your name, and you are done with Topic Two.",
      },
    ],
    match: {
      instruction: 'Tap a situation on the left, then tap the right response on the right. Match all 4 pairs.',
      left: [
        'You keep yawning and your eyelids feel heavy',
        'Your eyes close for a few seconds at highway speed',
        'You drink a coffee right before a short nap',
        'You are too tired to stay awake, hours from delivery',
      ],
      right: [
        'Stop somewhere safe and call it in — no load is worth a life',
        'Microsleep — the truck just drove itself, blind',
        'Early warning signs — believe them and act now',
        'The coffee nap — you wake up as the caffeine kicks in',
      ],
      // pairs[leftIndex] = rightIndex
      pairs: [2, 1, 3, 0],
      // why[leftIndex] = one-line explanation shown once the pair locks in
      why: [
        'Yawning and heavy eyelids are the last warnings before the body takes over.',
        'At 65 mph, four seconds of microsleep is more than a football field with nobody driving.',
        'Caffeine takes about 30 minutes — nap first, wake up with both working.',
        'Not fit to drive means parked and calling in early, while it is still a schedule problem.',
      ],
    },
    mcq: [
      {
        q: 'What is the only real cure for driver fatigue?',
        options: [
          'Cold air from an open window',
          'An energy drink',
          'Sleep',
          'Turning the music up loud',
        ],
        correct: 2,
        why: 'Coffee and tricks only mask the signs for a while. Nothing replaces sleep.',
      },
      {
        q: 'Your eyes start closing while you are driving. What is the professional move?',
        options: [
          'Push through — the delivery is close',
          'Get off the road to a safe, legal place and rest — then call dispatch',
          'Open the window and sing along with the radio',
          'Drive faster so you arrive sooner',
        ],
        correct: 1,
        why: 'Fighting sleep behind the wheel is how fatigue crashes happen. Park first, then call.',
      },
      {
        q: 'How long should a power nap be?',
        options: [
          'Five minutes is plenty',
          'About an hour',
          'As long as you want',
          'Twenty to thirty minutes',
        ],
        correct: 3,
        why: 'Twenty to thirty minutes restores alertness. Much longer drops you into deep sleep and you wake up groggy.',
      },
    ],
    acknowledgment: 'I confirm that I listened to the Safety Training Topic 2: Sleep Well, Drive Awake, completed the knowledge checks, and understood the content — including the warning signs of fatigue, the danger of microsleep, that sleep is the only cure, how to take a power nap and use caffeine honestly, protecting my sleep at home, and that when I cannot stay awake I will stop somewhere safe and call it in.',
  },
  {
    id: 'topic-03',
    category: 'rules',
    title: 'Your Hours, Your License',
    subtitle: 'Topic 3 · Hours of service — the rules that protect you',
    audioBase: '/audio/training/',
    screens: [
      {
        headline: 'WHY THE HOURS EXIST',
        lines: [
          'Hours-of-service rules are federal law',
          'They protect you, the public, and your license',
        ],
        audio: 't3-screen-1.mp3',
        narration: "Welcome to Topic Three: Your Hours, Your License. This one is on the rules shelf, because these are not suggestions. The hours-of-service rules are federal law, written by the FMCSA after decades of crashes caused by exhausted drivers. They exist for three reasons: to protect you, to protect everyone sharing the road with an eighty-thousand-pound truck, and to protect your license — the license your whole living depends on. A driver who treats the hours as paperwork will eventually lose both. A professional treats them as the frame the whole day is built inside. Let us learn the frame.",
      },
      {
        headline: 'THE ELEVEN AND THE FOURTEEN',
        lines: [
          '11 hours of driving, inside a 14-hour window',
          'When the window closes, driving stops',
        ],
        audio: 't3-screen-2.mp3',
        narration: "Here are the two numbers that run your day. After a full ten hours off, you may drive up to eleven hours. But those eleven hours must fit inside a fourteen-hour window that starts the moment you come on duty — not when you start driving. Fueling, inspections, waiting at the port: the clock runs through all of it. And here is the part that catches drivers: when the fourteen closes, driving stops — even if you only drove six hours. Leftover driving time does not stretch the window. The window is a wall, not a guideline. Plan every day so the delivery happens well before that wall, not against it.",
      },
      {
        headline: 'TEN HOURS OFF RESETS YOU',
        lines: [
          'A full 10 hours off duty starts a fresh window',
          'Short breaks pause nothing — they just pass',
        ],
        audio: 't3-screen-3.mp3',
        narration: "The reset is simple, and it is strict: ten consecutive hours off duty gives you a fresh eleven and a fresh fourteen. Off duty means off duty — at home, in the sleeper, truly released from work. Nine hours and fifty minutes is not a reset. A long lunch is not a reset. Breaks during the day are valuable for rest, and one of them is required, which we will get to — but they do not stop the fourteen-hour clock and they do not give hours back. Only the full ten does. That is why protecting your off-duty time matters so much: tonight's ten hours is tomorrow's legal day. Guard it like it is part of the job, because it is.",
      },
      {
        headline: 'THE 30-MINUTE BREAK',
        lines: [
          'After 8 hours of driving: a 30-minute interruption',
          'Off duty, sleeper, or on duty not driving all count',
        ],
        audio: 't3-screen-4.mp3',
        narration: "One more rule, and it is the one drivers forget most: after eight hours of driving time, you may not drive again until you take a break of at least thirty minutes. Notice it counts driving time, not duty time. The break can be off duty, in the sleeper, or on duty but not driving — fueling and paperwork count, if you are not behind the wheel. Smart drivers plan the break into the day: fuel, eat, walk around, right around the middle of the shift, so the rule never sneaks up near a delivery. The ELD warns you as you approach it. Listen to the warning. A thirty-minute pause beats an hours-of-service violation every time.",
      },
      {
        headline: 'THE 70-HOUR WEEK',
        lines: [
          '70 hours of duty in 8 days — then no driving',
          'A 34-hour restart can reset the count',
        ],
        audio: 't3-screen-5.mp3',
        narration: "Zoom out from the day to the week. You may not drive after sixty or seventy hours on duty in seven or eight days — for our operation, the limit is seventy hours in eight days. Every duty hour counts: driving, loading, fueling, waiting on duty. When you reach the limit, you do not drive until hours fall off the back of the count, day by day — or until you take a restart: thirty-four consecutive hours off, which resets the weekly count to zero. This is why the company watches hours across the week, not just the day. If your week is filling up fast, say so early. A surprise at the limit helps nobody — least of all you, parked somewhere you did not plan to be.",
      },
      {
        headline: 'YOUR ELD TELLS THE TRUTH',
        lines: [
          'Never edit your log to make a load fit',
          'Mistakes get annotated honestly — that is the only fix',
        ],
        audio: 't3-screen-6.mp3',
        narration: "Now the rule this company does not bend: your ELD tells the truth. Never edit your records to make a load fit. Never drive on someone else's login. Never call a drive 'off duty' that was not. At roadside, an officer sees the log as it is, and edited logs are easy to spot and expensive to explain. Genuine mistakes happen — you picked the wrong duty status, you forgot to log a fuel stop. Those get fixed the honest way: an annotation that explains the correction, in the open. The difference is intent. An annotation corrects a mistake. An edit rewrites history. One is professional. The other can end a career and put the company's authority at risk. Never cross that line.",
      },
      {
        headline: 'PLAN THE DAY INSIDE THE HOURS',
        lines: [
          'Check the math before you roll',
          'If the math fails, speak up while it is still paper',
        ],
        audio: 't3-screen-7.mp3',
        narration: "Professionals do the math before they roll. Before you start, look at the day whole: How many driving hours do you have? When does your window close? Where is the appointment, and what does the drive honestly take — with port lines, traffic, and fuel? If the math does not fit, that is not your failure — it is information, and dispatch needs it early, while the plan can still change on paper. A call at six in the morning fixes a schedule. A call at six in the evening, from the side of the road, fixes nothing. Speaking up early is a skill, and this company respects it. The drivers who never have hours problems are the ones who check the math first — every single day.",
      },
      {
        headline: 'HOURS ARE YOUR LICENSE',
        lines: [
          'Violations mean points, fines, and out-of-service',
          'The schedule changes. The log never does.',
        ],
        audio: 't3-screen-8.mp3',
        narration: "Let us finish plainly. Hours violations are not small things. They bring CSA points for you and for the company, fines, and an out-of-service order that parks you on the spot — and they follow your record to every future employer. Worse, if the worst happens while you are over hours, everything about that crash gets ten times harder — legally, financially, personally. No load at S&L is worth that. So the company's rule stands: the schedule changes; the log never does. Do your ten off. Drive your eleven inside the fourteen. Take your break. Watch your seventy. And speak up early, every time. That is how you keep your hours — and your license — clean. Now the two short checks, your signature, and Topic Three is done.",
      },
    ],
    match: {
      instruction: 'Tap a situation on the left, then tap the right response on the right. Match all 4 pairs.',
      left: [
        'You have driven 11 hours and the load is 30 minutes away',
        'Your 14-hour window closes at 6 PM',
        'Eight hours of driving without a break',
        'A mistake on your log needs fixing',
      ],
      right: [
        'A 30-minute break comes first — then you may drive again',
        'Driving stops — the window does not stretch',
        'Annotate it honestly through the proper process — never rewrite history',
        'You are done driving — park it, the hours are the law',
      ],
      // pairs[leftIndex] = rightIndex
      pairs: [3, 1, 0, 2],
      // why[leftIndex] = one-line explanation shown once the pair locks in
      why: [
        'Eleven hours of driving is the cap. Thirty more minutes is still a violation.',
        'The 14-hour window ends driving even if drive time is left.',
        'The break rule counts driving time: 8 hours of driving needs a 30-minute interruption.',
        'Honest annotations fix mistakes. Edited logs end careers.',
      ],
    },
    mcq: [
      {
        q: 'After 10 hours off, how many hours can you drive, and inside what window?',
        options: [
          '12 hours inside a 16-hour window',
          '11 hours inside a 14-hour window',
          '10 hours inside a 12-hour window',
          'As long as you feel fine',
        ],
        correct: 1,
        why: 'Eleven driving hours, all inside the 14-hour window that starts when you come on duty.',
      },
      {
        q: 'You still have driving hours left, but your 14-hour window just closed. What happens?',
        options: [
          'You can finish the delivery if it is close',
          'You can drive if dispatch says yes',
          'You must stop driving until you take 10 hours off',
          'You can drive on-duty time only',
        ],
        correct: 2,
        why: 'When the window closes, driving stops — leftover drive time does not carry past it.',
      },
      {
        q: 'Dispatch asks you to make a load fit by adjusting your ELD records. What do you do?',
        options: [
          'Do it this once',
          'Refuse to edit the log and speak up early so the schedule changes',
          'Let dispatch log in and do it',
          'Drive off-duty to save hours',
        ],
        correct: 1,
        why: 'Never edit your ELD to make a load fit. The schedule changes — the log never does.',
      },
    ],
    acknowledgment: 'I confirm that I listened to the Safety Training Topic 3: Your Hours, Your License, completed the knowledge checks, and understood the content — including the 11-hour driving limit, the 14-hour window, the 10-hour reset, the 30-minute break after 8 driving hours, the 70-hour week, and that I will never edit my ELD records to make a load fit.',
  },
  {
    "id": "topic-04",
    "category": "driving",
    "title": "Space Is Your Safety",
    "subtitle": "Topic 4 · Defensive driving — room to stop, room to live",
    "audioBase": "/audio/training/",
    "screens": [
      {
        "headline": "DRIVE DEFENSIVELY, ALWAYS",
        "lines": [
          "You cannot control other drivers",
          "You control your space, your speed, your attention"
        ],
        "audio": "t4-screen-1.mp3",
        "narration": "Welcome to Topic Four: Space Is Your Safety. This is the driving shelf — the craft itself. Defensive driving starts with one honest fact: you cannot control the other drivers. Not the texting teenager, not the rushed delivery van, not the car that brakes for no reason. You control exactly three things: the space around your truck, your speed, and your attention. That is the whole game. A defensive driver expects mistakes from everyone else and has already decided what to do when they happen. Nothing in this topic is fancy. It is the habits that separate the professional who arrives from the driver who almost did."
      },
      {
        "headline": "FOLLOWING DISTANCE IS LIFE",
        "lines": [
          "A loaded truck needs 6 to 7 seconds at highway speed",
          "When in doubt, back off more"
        ],
        "audio": "t4-screen-2.mp3",
        "narration": "If you remember one number from this topic, make it this one. A loaded combination truck at highway speed needs about six to seven seconds of following distance — roughly one second for every ten feet of vehicle, plus one more. Count it the simple way: when the vehicle ahead passes a sign, count one-thousand-one, one-thousand-two, up to six or seven before you pass the same sign. If you arrive early, you are too close. Space is what turns a panic stop into a normal stop. When a car cuts in and steals your cushion, do not tailgate in anger. Breathe, back off, rebuild the space. Your following distance is not lost time. It is the cheapest insurance you will ever carry."
      },
      {
        "headline": "SPEED FOR THE CONDITIONS",
        "lines": [
          "The speed limit is for perfect conditions",
          "Rain, fog, and traffic all mean: slow down"
        ],
        "audio": "t4-screen-3.mp3",
        "narration": "The posted speed limit assumes perfect conditions: dry road, clear view, light traffic. Real life rarely offers all three. Rain makes the road slick — especially in the first minutes, when oil floats to the top. Fog steals your view of what is ahead. Heavy traffic means other people's mistakes arrive with no warning. In every one of those, the professional slows down and adds space — well before trouble, not during it. Most speed-related truck crashes are not over the limit. They are too fast for the conditions. The load is never graded on how fast you went. It is graded on whether you arrived. Drive the conditions, not the sign."
      },
      {
        "headline": "INTERSECTIONS AND BLIND SPOTS",
        "lines": [
          "Intersections are where crashes happen",
          "Cars hide in your No-Zone — expect them there"
        ],
        "audio": "t4-screen-4.mp3",
        "narration": "Two places demand your best attention. First: intersections. Most serious crashes happen where roads cross — a light that just turned, a car running late through a yellow, a turn across your path. Slow down, cover the brake, and look both ways even when you have the green. Green is permission, not protection. Second: your blind spots. A combination truck has No-Zones on every side — behind the trailer, up both sides, and right in front of the cab — where a whole car can disappear. Cars love to linger beside a trailer. Check your mirrors like you expect someone to be hiding there, because sooner or later, someone is."
      },
      {
        "headline": "SCAN FAR AHEAD",
        "lines": [
          "Look 15 seconds ahead, not 15 feet",
          "Mirrors every few seconds — know your whole picture"
        ],
        "audio": "t4-screen-5.mp3",
        "narration": "Where you look decides what you can do. Aim your eyes fifteen seconds ahead — far down the road — not at the bumper in front of you. Out there you can see brake lights ripple, traffic bunching, a merge going wrong, debris in the lane — while there is still time to slow down smoothly instead of standing on the brakes. Then keep the whole picture fresh: mirrors every few seconds, a glance at your gauges, a check of what is beside and behind you. And always know your escape: if the lane ahead closed right now, where would you go? The driver who scans far ahead is rarely surprised. Surprises are what hurt people."
      },
      {
        "headline": "BACKING: GET OUT AND LOOK",
        "lines": [
          "Most backing damage happens in the last few feet",
          "Unsure? Stop. Get out. Look again."
        ],
        "audio": "t4-screen-6.mp3",
        "narration": "Now the slow-speed trap: backing. More small crashes happen in the last few feet of a backing move than anywhere else in this job. The rule has a name drivers use everywhere: GOAL — Get Out And Look. Before you back, walk the path: the dock, the poles, the ground, the cars, the people. Set yourself a reference point and keep it in sight. Back slowly, on the driver's side when you can, so you can see. And the golden rule: the moment you are unsure — you lost your reference, something changed, you just do not feel it — stop, get out, and look again. GOAL costs one minute. A backing crash costs your record, your day, and sometimes your job."
      },
      {
        "headline": "WEATHER AND NIGHT",
        "lines": [
          "Wet roads can double your stopping distance",
          "At night, never outdrive your headlights"
        ],
        "audio": "t4-screen-7.mp3",
        "narration": "Weather and darkness change every number in this topic. On wet pavement, a loaded truck can need twice the room to stop — so double your following distance and slow down early. In fog, slow down more, use your low beams, and if you cannot see, get off the road somewhere safe; parked is better than blind. At night, never outdrive your headlights: if you cannot stop inside the stretch of road you can see, you are going too fast. And remember Topic Two — night is when fatigue hits hardest. Space, speed, and rest work together. The conditions set the rules. The professional obeys them before the road enforces them."
      },
      {
        "headline": "ARRIVE — THAT IS THE JOB",
        "lines": [
          "Defensive driving is a habit, not an event",
          "The professional is the one who arrives"
        ],
        "audio": "t4-screen-8.mp3",
        "narration": "We finish with the point of it all. Defensive driving is not a technique you use once. It is a habit you build until it runs by itself: space around the truck, speed for the conditions, eyes far ahead, and a walk-around whenever you back. Some days a driver will take your space, steal your green light, and test your patience — and you will let them, because your goal is bigger than their moment. The goal is to arrive: load delivered, truck whole, license clean, and you home to your family. That is the job. Now the two short checks, your signature, and Topic Four is complete. Drive safe — and arrive."
      }
    ],
    "match": {
      "instruction": "Tap a situation on the left, then tap the right response on the right. Match all 4 pairs.",
      "left": [
        "A car cuts in and takes your following distance",
        "Rain starts and the road turns slick",
        "You are backing into a tight dock",
        "Brake lights ripple far ahead on the highway"
      ],
      "right": [
        "Slow down early and smoothly — something is happening up there",
        "Back off and rebuild your space — your distance is your safety",
        "Get out and look — and look again whenever you are unsure",
        "Slow down and add distance — wet roads need much more room to stop"
      ],
      // pairs[leftIndex] = rightIndex
        "pairs": [
        1,
        3,
        2,
        0
      ],
      "why": [
        "A cut-in steals your cushion. Rebuild it right away — do not tailgate in anger.",
        "A loaded truck on wet pavement can need twice the room to stop.",
        "Most backing damage happens in the last few feet. GOAL is free insurance.",
        "Scanning 15 seconds ahead turns surprises into plans."
      ]
    },
    "mcq": [
      {
        "q": "What is the main job of defensive driving?",
        "options": [
          "Never let anyone pass you",
          "Keep space around your truck and expect other drivers to make mistakes",
          "Always drive at the speed limit",
          "Use the horn early and often"
        ],
        "correct": 1,
        "why": "You cannot control other drivers. You control your space, your speed, and your attention."
      },
      {
        "q": "On the highway in good weather, about how much following distance does a loaded combination truck need?",
        "options": [
          "Two seconds",
          "Three seconds",
          "Six to seven seconds",
          "It does not matter if your brakes are good"
        ],
        "correct": 2,
        "why": "A loaded truck needs far more room to stop — around one second per ten feet of vehicle length, plus one."
      },
      {
        "q": "You are backing toward a dock and you lose sight of your reference point. What do you do?",
        "options": [
          "Keep backing slowly — it was clear a second ago",
          "Speed up to finish before anything changes",
          "Stop, get out, and look again",
          "Ask another driver to shout directions from his cab"
        ],
        "correct": 2,
        "why": "When you are unsure, stop and look. GOAL costs a minute; a backing crash costs much more."
      }
    ],
    "acknowledgment": "I confirm that I listened to the Safety Training Topic 4: Space Is Your Safety, completed the knowledge checks, and understood the content — including keeping a safe following distance, driving at a speed for the conditions, scanning far ahead, watching blind spots and intersections, and getting out and looking whenever I back up or feel unsure."
  },
];

function getTopic(id) {
  return TOPICS.find((t) => t.id === id) || null;
}

// Step layout inside the player: screens 0..N-1, then the match check,
// then the MCQ check, then the sign screen. Steps are indexes into
// that sequence (used for resume).
function stepCount(topic) {
  return topic.screens.length + 3; // screens + match + mcq + sign
}

// Server-side verification of a submitted answers object.
// answers = { match: { "0": 2, "1": 3, ... }, mcq: [1, 2, 3] }
// Returns { ok: bool, failed: ['match'|'mcq', ...] }.
function checkAnswers(topic, answers) {
  const failed = [];
  const a = answers && typeof answers === 'object' ? answers : {};

  const m = a.match && typeof a.match === 'object' ? a.match : {};
  let matchOk = true;
  for (let i = 0; i < topic.match.pairs.length; i++) {
    if (Number(m[i]) !== topic.match.pairs[i]) { matchOk = false; break; }
  }
  if (!matchOk) failed.push('match');

  const q = Array.isArray(a.mcq) ? a.mcq : [];
  let mcqOk = q.length === topic.mcq.length;
  if (mcqOk) {
    for (let i = 0; i < topic.mcq.length; i++) {
      if (Number(q[i]) !== topic.mcq[i].correct) { mcqOk = false; break; }
    }
  }
  if (!mcqOk) failed.push('mcq');

  return { ok: failed.length === 0, failed };
}

module.exports = { TOPICS, CATEGORIES, groupByCategory, getTopic, stepCount, checkAnswers };
