//! #17761: the rules for a page that wants the microphone or camera. Refused unless a person is
//! looking at the page and says yes, or said yes to this site before. Any doubt on the way, up to the
//! moment WebKit is told, is a no.

use super::*;
use crate::browser::hosts::is_local;

/// WebKit delays the start a little after a yes; past this the page never used it.
const START_WAIT: Duration = Duration::from_secs(5);
/// Allow stays off this long, so a press meant for what was there before cannot land on it.
const LOOK: Duration = Duration::from_secs(1);
/// A click made this soon after an agent worked the app's own UI may be the agent's.
const AGENT_UI: Duration = Duration::from_secs(10);

const BOTH: [&str; 2] = ["microphone", "camera"];

impl WebOrigin {
    fn secure(&self) -> bool {
        !self.host.is_empty() && (self.scheme == "https" || (self.scheme == "http" && is_local(&self.host)))
    }

    /// How the question and the permission list name it.
    fn name(&self) -> String {
        if self.port == 0 { self.host.clone() } else { format!("{}:{}", self.host, self.port) }
    }
}

impl Devices {
    pub fn any(self) -> bool { self.microphone || self.camera }
    fn or(self, other: Devices) -> Self { Devices { microphone: self.microphone || other.microphone, camera: self.camera || other.camera } }
    fn has(self, device: &str) -> bool { if device == "camera" { self.camera } else { self.microphone } }
    fn from(f: impl Fn(&str) -> bool) -> Self { Devices { microphone: f("microphone"), camera: f("camera") } }
    fn words(self) -> &'static str {
        match (self.microphone, self.camera) {
            (true, true) => "camera and microphone",
            (false, true) => "camera",
            _ => "microphone",
        }
    }
}

/// What the confirmation asks. `id` is the request's: answering the request closes it.
#[derive(Debug, Clone, PartialEq)]
pub struct Question {
    pub id: u64,
    pub host: String,
    /// The page around an embedded site.
    pub page_host: Option<String>,
    pub devices: Devices,
    /// How long Allow stays off.
    pub wait: Duration,
}

impl Question {
    pub fn title(&self) -> String { format!("\u{201c}{}\u{201d} wants to use your {}", self.host, self.devices.words()) }
    pub fn detail(&self) -> String {
        let inside = self.page_host.as_ref().map(|p| format!("It is embedded in a page from {p}. ")).unwrap_or_default();
        format!("{inside}While it is in use, the browser toolbar shows a Stop button.")
    }
}

/// A remembered yes. An embedded site's yes counts only inside the page it was given in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeviceGrant {
    top: WebOrigin,
    frame: WebOrigin,
    device: String,
}

impl CaptureRequest {
    fn grant(&self, device: &str) -> DeviceGrant {
        DeviceGrant { top: self.top.clone(), frame: self.frame.clone(), device: device.into() }
    }

    fn grants(&self) -> impl Iterator<Item = DeviceGrant> + '_ {
        BOTH.into_iter().filter(|d| self.devices.has(d)).map(|d| self.grant(d))
    }
}

#[derive(Clone)]
struct Pending {
    request: CaptureRequest,
    missing: Devices,
    since: Instant,
}

/// Capture we ended, until WebKit says it is over.
#[derive(Clone)]
struct Stopping {
    since: Instant,
    devices: Devices,
    failed: bool,
}

impl Stopping {
    fn overdue(&self, now: Instant, wait: Duration) -> bool { self.failed || now.saturating_duration_since(self.since) >= wait }
}

/// One page's side of it.
#[derive(Clone, Default)]
pub struct PageCapture {
    ask: Option<Pending>,
    /// A yes on its way to WebKit, and when it runs out. The main thread looks here again right before
    /// it says so, and whatever took it away in between wins.
    granting: Option<(CaptureRequest, Instant)>,
    allowed: Devices,
    /// Whose yes the page is using now.
    in_use: Vec<DeviceGrant>,
    granted_at: Option<Instant>,
    seen: bool,
    /// What WebKit last said the page holds.
    level: Devices,
    stopping: Option<Stopping>,
    /// When the document, the yes or the stop last changed. What was read or tried before that is
    /// about something else and is dropped.
    changed: Option<Instant>,
    /// Its window or the app was hidden or minimised at the last look. Covered is not away.
    away: bool,
    /// Yes for this document only.
    once: Vec<DeviceGrant>,
    hidden_since: Option<Instant>,
    system_denied: Option<Devices>,
    /// An agent touched the page, or Stop was pressed, and no person has used it since.
    blocked: bool,
    /// The document an agent touched or Stop was pressed in: a remembered yes is asked again.
    tainted: bool,
    /// The touch may still load another document, which is then the agent's too.
    taint_next: bool,
    /// A person opened or used the page since an agent last did.
    person: bool,
}

impl PageCapture {
    pub fn block(&mut self) {
        self.blocked = true;
        self.tainted = true;
        self.taint_next = true;
        self.person = false;
        self.once.clear();
        self.system_denied = None;
        self.granting = None;
    }

    pub fn person_used(&mut self) {
        self.blocked = false;
        self.person = true;
    }

    /// A popup is as trusted as the page that opened it.
    pub fn inherit(&mut self, opener: &PageCapture, driven: bool) {
        self.blocked = opener.blocked || driven;
        self.tainted = opener.tainted || driven;
        self.taint_next = opener.taint_next || driven;
        self.person = opener.person && !driven;
    }

    /// Listening or watching, about to, or not proven to have stopped.
    pub fn live(&self) -> bool { self.allowed.any() || self.level.any() || self.granting.is_some() || self.stopping.is_some() }
    pub fn busy(&self) -> bool { self.live() || self.ask.is_some() }
    /// Asking, or a yes is on its way.
    pub fn pending(&self) -> bool { self.ask.is_some() || self.granting.is_some() }
    pub fn system_denied(&self) -> Option<Devices> { self.system_denied }

    /// The native page is gone: nothing it held survives, what we know about its trust does.
    pub fn unload(&mut self) {
        *self = PageCapture { blocked: self.blocked, tainted: self.tainted, taint_next: self.taint_next, person: self.person, ..Default::default() };
    }

    /// Takes back a question and a yes that WebKit has not heard yet.
    fn drop_pending(&mut self) -> Option<u64> {
        if let Some((request, _)) = self.granting.take() { self.forget_once(&request); }
        self.ask.take().map(|a| a.request.id)
    }

    /// A yes that WebKit never heard is not a yes for the next request either.
    fn forget_once(&mut self, request: &CaptureRequest) {
        self.once.retain(|once| !request.grants().any(|g| g == *once));
    }

    /// What the page is shown to use: WebKit's word, and ours for what is starting or stopping.
    pub fn shown(&self) -> Option<Devices> {
        let mut now = self.level;
        if !self.seen { now = now.or(self.allowed); }
        if let Some(s) = &self.stopping { now = now.or(s.devices); }
        now.any().then_some(now)
    }

    fn start(&mut self, request: &CaptureRequest, now: Instant) {
        self.allowed = self.allowed.or(request.devices);
        for grant in request.grants() { if !self.in_use.contains(&grant) { self.in_use.push(grant); } }
        self.granted_at = Some(now);
        self.changed = Some(now);
        self.seen = false;
        self.stopping = None;
        self.system_denied = None;
        // the window was in sight a moment ago
        self.hidden_since = None;
    }

    fn end(&mut self, now: Instant) {
        if let Some(devices) = self.shown() {
            if self.stopping.is_none() { self.stopping = Some(Stopping { since: now, devices, failed: false }); }
        }
        self.changed = Some(now);
        self.granting = None;
        self.allowed = Devices::default();
        self.in_use.clear();
        self.granted_at = None;
        self.seen = false;
    }

    fn uses(&self, matches: &impl Fn(&DeviceGrant) -> bool) -> bool {
        self.in_use.iter().any(matches) || self.granting.as_ref().is_some_and(|(r, _)| r.grants().any(|g| matches(&g)))
    }
}

impl Proj {
    /// Only a page on screen that no agent is working in may ask or be allowed.
    fn may_capture(&self, page: &str) -> bool {
        self.page(page).is_some_and(|r| self.wants_shown(r) && r.st.driver.is_none() && !r.cap.blocked)
    }
}

fn held() -> BrowserError {
    BrowserError::new("held_by_user", "a page here is using the operator's microphone or camera; wait until it stops")
}

impl BrowserCore {
    fn answer_no(&self, ids: impl IntoIterator<Item = u64>) {
        for id in ids { self.backend.capture_answer(id, None); }
    }

    /// Sends a yes that is checked once more on the main thread, in the same step that tells WebKit.
    fn send_yes(&self, project: &str, page: &str, id: u64) {
        let Some(core) = self.me.upgrade() else { return self.answer_no([id]) };
        let (project, page) = (project.to_string(), page.to_string());
        self.backend.capture_answer(id, Some(Box::new(move || core.confirm_grant(&project, &page, id))));
    }

    fn confirm_grant(&self, project: &str, page: &str, id: u64) -> bool {
        let on_screen = self.backend.can_ask(project);
        if self.peek(project, |p| p.page(page).is_none()).unwrap_or(true) { return false; }
        let (now, mut yes) = (Instant::now(), false);
        self.update(project, |p| {
            let may = on_screen && p.may_capture(page);
            let Some(r) = p.page_mut(page) else { return };
            let Some((request, until)) = r.cap.granting.take_if(|(g, _)| g.id == id) else { return };
            if !may || now >= until || self.missing(project, &r.cap, &request).any() { return r.cap.forget_once(&request); }
            yes = true;
            r.cap.start(&request, now);
            r.st.capture = r.cap.shown();
        });
        yes
    }

    /// The devices of the request nobody has said yes to. Call with the projects lock held: the
    /// grants lock is only ever taken after it or alone.
    fn missing(&self, project: &str, cap: &PageCapture, request: &CaptureRequest) -> Devices {
        let saved = if cap.person && !cap.tainted { lock(&self.grants).get(project) } else { Vec::new() };
        Devices::from(|d| {
            let grant = request.grant(d);
            request.devices.has(d) && !cap.once.contains(&grant) && !saved.contains(&grant)
        })
    }

    pub(super) fn capture_requested(&self, project: &str, page: &str, request: CaptureRequest) {
        let id = request.id;
        let known = self.peek(project, |p| p.page(page).is_some_and(|r| !r.restored) && p.may_capture(page)).unwrap_or(false);
        if !known || !request.devices.any() || !request.top.secure() || !request.frame.secure() || !self.backend.can_ask(project) {
            return self.answer_no([id]);
        }
        let (now, mut yes, mut question, mut no) = (Instant::now(), false, None, Vec::new());
        self.update(project, |p| {
            let allowed = p.may_capture(page);
            let Some(r) = p.page_mut(page).filter(|_| allowed) else { return no.push(id) };
            no.extend(r.cap.drop_pending());
            let missing = self.missing(project, &r.cap, &request);
            if !missing.any() {
                r.cap.granting = Some((request, now + START_WAIT));
                yes = true;
                return;
            }
            question = Some(Question {
                id, host: request.frame.name(), page_host: (request.frame != request.top).then(|| request.top.name()),
                devices: missing, wait: LOOK.max(self.agent_ui_left()),
            });
            r.cap.hidden_since = None;
            r.cap.ask = Some(Pending { request, missing, since: now });
        });
        self.answer_no(no);
        if yes { self.send_yes(project, page, id); }
        if let Some(q) = question { self.ask_person(project, page, q); }
    }

    fn ask_person(&self, project: &str, page: &str, question: Question) {
        let Some(core) = self.me.upgrade() else { return };
        let (id, name, page) = (question.id, project.to_string(), page.to_string());
        self.backend.ask_device(project, question, Box::new(move |choice| core.answer_device(&name, &page, id, choice)));
    }

    /// Reached only from the confirmation's own buttons: no command, socket op or script leads here.
    fn answer_device(&self, project: &str, page: &str, id: u64, choice: Choice) {
        if self.peek(project, |p| p.page(page).is_none()).unwrap_or(true) { return; }
        let by_agent = !self.agent_ui_left().is_zero();
        if by_agent && choice != Choice::Deny { let _ = crate::changes::app_log(format!("browser capture {project} {page}: a yes right after an agent used the app was refused")); }
        let (now, mut answer) = (Instant::now(), None);
        self.update(project, |p| {
            let allowed = p.may_capture(page) && !by_agent && choice != Choice::Deny;
            let Some(r) = p.page_mut(page) else { return };
            let Some(Pending { request, missing: asked, since }) = r.cap.ask.take_if(|a| a.request.id == id) else { return };
            let until = since + self.ask_timeout;
            // a yes that was there when we asked may have been taken back since
            let missing = self.missing(project, &r.cap, &request);
            let yes = allowed && now < until && !BOTH.iter().any(|d| missing.has(d) && !asked.has(d));
            answer = Some(yes);
            if !yes { return; }
            let given = BOTH.into_iter().filter(|d| asked.has(d)).map(|d| request.grant(d));
            if choice == Choice::Site {
                // under the projects lock, like revoke, so neither can undo the other halfway
                let mut grants = lock(&self.grants);
                let mut list = grants.get(project);
                for grant in given.clone() { if !list.contains(&grant) { list.push(grant); } }
                grants.set(project, list);
            }
            r.cap.once.extend(given);
            r.cap.granting = Some((request, until.min(now + START_WAIT)));
        });
        match answer {
            Some(true) => self.send_yes(project, page, id),
            Some(false) => self.answer_no([id]),
            None => {}
        }
    }

    /// What WebKit said at `at` that the page holds, and whether its window was up.
    pub(super) fn capture_level(&self, project: &str, page: &str, level: Devices, on_screen: bool, at: Instant) {
        let (mut stop, mut changed) = (None, false);
        {
            let mut g = lock(&self.projects);
            let Some(r) = g.get_mut(project).and_then(|p| p.page_mut(page)).filter(|r| !r.restored) else { return };
            let (cap, now) = (&mut r.cap, Instant::now());
            cap.away = !on_screen;
            if cap.changed.is_some_and(|c| at < c) { return; }
            cap.level = level;
            if BOTH.iter().any(|d| level.has(d) && !cap.allowed.has(d)) {
                // started without a yes, or not over yet after we ended it
                cap.end(now);
                stop = cap.changed;
            } else if cap.allowed.any() {
                if level.any() {
                    cap.seen = true;
                } else if cap.seen || cap.granted_at.is_none_or(|at| at.elapsed() >= START_WAIT) {
                    cap.end(now);
                    stop = cap.changed;
                }
            }
            if !level.any() { cap.stopping = None; } else if let Some(s) = &mut cap.stopping { s.devices = level; }
            if r.st.capture != r.cap.shown() { changed = true; }
        }
        if changed { self.update(project, |p| if let Some(r) = p.page_mut(page) { r.st.capture = r.cap.shown(); }); }
        if stop.is_some() { self.native_stop(project, page, stop); }
    }

    /// `turn` is the page's `changed` when the stop was decided: a failure only counts for that stop.
    fn native_stop(&self, project: &str, page: &str, turn: Option<Instant>) {
        let Err(e) = self.backend.capture_stop(project, page) else { return };
        let _ = crate::changes::app_log(format!("browser capture {project} {page}: {}", e.message));
        self.update_quiet(project, |p| if let Some(s) = p.page_mut(page).filter(|r| r.cap.changed == turn).and_then(|r| r.cap.stopping.as_mut()) { s.failed = true; });
    }

    /// The page stays shown as live until WebKit reports that it is not (capture_level).
    fn end_capture(&self, project: &str, page: &str, also: impl FnOnce(&mut PageCapture)) {
        let mut turn = None;
        self.update(project, |p| {
            if let Some(r) = p.page_mut(page) {
                r.cap.end(Instant::now());
                also(&mut r.cap);
                r.st.capture = r.cap.shown();
                turn = r.cap.changed;
            }
        });
        self.native_stop(project, page, turn);
    }

    /// The operator's Stop. The page may not ask again until a person uses it.
    pub fn capture_stop(&self, project: &str, page: &str) {
        self.refuse_ask(project, page);
        self.end_capture(project, page, PageCapture::block);
    }

    /// Runs with every look at the page, also when it could not be read: unanswered questions, hidden
    /// pages and stops that did not work run out here.
    pub(super) fn capture_tick(&self, project: &str, page: &str, now: Instant, readable: bool) {
        if self.close_overdue(project, page, now) { return; }
        let (late, over) = {
            let mut g = lock(&self.projects);
            let Some(p) = g.get_mut(project) else { return };
            let shown = readable && p.page(page).is_some_and(|r| p.wants_shown(r) && !r.cap.away);
            let Some(r) = p.page_mut(page).filter(|r| !r.restored && r.cap.busy()) else { return };
            let past = |since: Instant, limit: Duration| now.saturating_duration_since(since) >= limit;
            let late = r.cap.ask.as_ref().is_some_and(|a| past(a.since, self.ask_timeout)) || r.cap.granting.as_ref().is_some_and(|(_, until)| now >= *until);
            if shown { r.cap.hidden_since = None; }
            let over = !shown && past(*r.cap.hidden_since.get_or_insert(now), self.capture_grace);
            (late, over)
        };
        if late || over { self.refuse_ask(project, page); }
        if over && self.peek(project, |p| p.page(page).is_some_and(|r| r.cap.allowed.any())).unwrap_or(false) {
            self.end_capture(project, page, |cap| { cap.once.clear(); cap.hidden_since = None; });
        }
    }

    /// Stop did not work in time: closes the page. True when it was closed; if closing fails the next
    /// look tries again. The close carries the document and stop it is for (`changed`), and that is
    /// checked again on the main thread in the step that closes. New documents arrive there too, so a
    /// newer one, or a page that just stopped, is left alone.
    fn close_overdue(&self, project: &str, page: &str, now: Instant) -> bool {
        let Ok(_guard) = self.lifecycle.try_lock() else { return false };
        let wait = self.stop_wait;
        let due = move |r: &PageRec| !r.restored && r.cap.stopping.as_ref().is_some_and(|s| s.overdue(now, wait));
        let found = self.peek(project, |p| p.page(page).filter(|r| due(r)).map(|r| (r.cap.changed, r.cap.shown().unwrap_or_default().words()))).flatten();
        let (Some((turn, words)), Some(core)) = (found, self.me.upgrade()) else { return false };
        let (name, id) = (project.to_string(), page.to_string());
        let closed = self.backend.close_page_if(project, page, Box::new(move || {
            let mut g = lock(&core.projects);
            let Some(r) = g.get_mut(&name).and_then(|p| p.page_mut(&id)).filter(|r| r.cap.changed == turn && due(r)) else { return false };
            r.restored = true;
            true
        }));
        if let Ok(false) = closed { return false; }
        let _ = crate::changes::app_log(format!("browser capture {project} {page}: stop did not work, closed the page: {:?}", closed.as_ref().err()));
        self.update(project, |p| {
            let Some(r) = p.page_mut(page) else { return };
            if closed.is_err() { r.restored = false; return; }
            r.unloaded();
            r.st.error = Some(NavigationFailure { url: r.st.url.clone(), reason: format!("Trantor could not stop the {words} here, so it closed this page."), stopped: false });
            if p.pages.iter().all(|r| r.restored) { p.state.popped_out = false; }
        });
        true
    }

    pub(super) fn refuse_ask(&self, project: &str, page: &str) {
        if !self.peek(project, |p| p.page(page).is_some_and(|r| r.cap.pending())).unwrap_or(false) { return; }
        let mut id = None;
        self.update(project, |p| id = p.page_mut(page).and_then(|r| r.cap.drop_pending()));
        self.answer_no(id);
    }

    /// The pages move to another window, and a confirmation cannot follow.
    pub(super) fn refuse_all_asks(&self, project: &str) {
        let pages: Vec<String> = self.peek(project, |p| p.pages.iter().map(|r| r.st.id.clone()).collect()).unwrap_or_default();
        for page in pages { self.refuse_ask(project, &page); }
    }

    /// A new document is in the page: the old one's question, yes and "once" went with it.
    pub(super) fn capture_new_document(&self, project: &str, page: &str) {
        self.refuse_ask(project, page);
        self.update_quiet(project, |p| {
            if let Some(r) = p.page_mut(page) {
                let now = Instant::now();
                // the old document's stop is not this one's: it gets its own time
                if let Some(s) = &mut r.cap.stopping { s.since = now; s.failed = false; }
                r.cap.end(now);
                r.st.capture = r.cap.shown();
                r.cap.once.clear();
                r.cap.system_denied = None;
                r.cap.tainted = r.cap.blocked || r.cap.taint_next || r.st.driver.is_some();
                r.cap.taint_next = false;
            }
        });
    }

    pub(super) fn capture_system_refused(&self, project: &str, page: &str, devices: Devices) {
        if !self.peek(project, |p| p.may_capture(page)).unwrap_or(false) { return; }
        self.update(project, |p| if let Some(r) = p.page_mut(page) { r.cap.system_denied = Some(devices); });
    }

    pub fn dismiss_system_denied(&self, project: &str) {
        self.update(project, |p| for r in &mut p.pages { r.cap.system_denied = None; });
    }

    // ---- agents ------------------------------------------------------------------------------

    /// An agent stays out while the operator's page listens or watches.
    pub(super) fn capture_gate(&self, project: &str) -> BrowserResult<()> {
        if self.peek(project, |p| p.pages.iter().any(|r| r.cap.live())).unwrap_or(false) { Err(held()) } else { Ok(()) }
    }

    /// An agent is about to load, change or bring forward these pages. Nothing in the project may be
    /// listening, checked in the same step.
    pub(super) fn agent_takes(&self, project: &str, takes: impl Fn(&str) -> bool) -> BrowserResult<()> {
        let mut no = Vec::new();
        {
            let mut g = lock(&self.projects);
            let p = self.entry(&mut g, project);
            if p.pages.iter().any(|r| r.cap.live()) { return Err(held()); }
            for r in p.pages.iter_mut().filter(|r| takes(&r.st.id)) {
                no.extend(r.cap.drop_pending());
                r.cap.block();
            }
            p.sync();
            if !no.is_empty() { self.emitter.state(&p.state); }
        }
        self.answer_no(no);
        Ok(())
    }

    /// Agents can click the app's own UI, but not while a device question is open. Runs on the main
    /// thread in the step that sends the input: questions arrive there too, so none can slip between.
    pub(super) fn gate_app_input(&self) -> BrowserResult<()> {
        if lock(&self.projects).values().any(|p| p.pages.iter().any(|r| r.cap.pending())) {
            return Err(BrowserError::new("held_by_user", "the operator is being asked about the microphone or camera; only they can answer"));
        }
        *lock(&self.agent_ui) = Some(Instant::now());
        Ok(())
    }

    /// How much longer what happens in the app's own UI may be an agent's doing.
    pub(super) fn agent_ui_left(&self) -> Duration {
        lock(&self.agent_ui).map_or(Duration::ZERO, |at| AGENT_UI.saturating_sub(at.elapsed()))
    }

    // ---- remembered sites --------------------------------------------------------------------

    pub(super) fn device_permissions(&self, project: &str) -> Vec<Permission> {
        lock(&self.grants).get(project).into_iter().map(|g| Permission {
            host: g.frame.name(), rule: "site".into(), page_host: (g.frame != g.top).then(|| g.top.name()), device: Some(g.device),
        }).collect()
    }

    /// Forgets the site and stops every page that uses or is about to use this yes, found by the
    /// origin it was given to: the address shown may already be the next page's.
    pub fn device_revoke(&self, project: &str, host: &str, page_host: Option<&str>, device: &str) {
        let matches = |g: &DeviceGrant| g.device == device && g.frame.name() == host && g.top.name() == page_host.unwrap_or(host);
        let (mut stop, mut no) = (Vec::new(), Vec::new());
        self.update(project, |p| {
            // the list and the pages change under the projects lock, as when a yes is saved
            let mut grants = lock(&self.grants);
            let mut list = grants.get(project);
            list.retain(|g| !matches(g));
            grants.set(project, list);
            for r in &mut p.pages {
                r.cap.once.retain(|g| !matches(g));
                let asking = r.cap.ask.as_ref().is_some_and(|a| a.request.grants().any(|g| matches(&g)));
                let uses = r.cap.uses(&matches);
                if asking || uses { no.extend(r.cap.drop_pending()); }
                if uses {
                    r.cap.end(Instant::now());
                    r.cap.block();
                    r.st.capture = r.cap.shown();
                    stop.push((r.st.id.clone(), r.cap.changed));
                }
            }
        });
        self.answer_no(no);
        for (page, turn) in stop { self.native_stop(project, &page, turn); }
    }
}
