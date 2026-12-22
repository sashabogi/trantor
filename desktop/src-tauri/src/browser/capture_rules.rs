//! #17761: the rules for a page that wants the microphone or camera. Refused unless a person is
//! looking at the page and says yes, or said yes to this site before.

use super::*;
use crate::browser::hosts::is_local;

/// WebKit delays the start a little after a yes; past this the page never used it.
const START_WAIT: Duration = Duration::from_secs(5);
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
    fn any(self) -> bool { self.microphone || self.camera }
    fn has(self, device: &str) -> bool { if device == "camera" { self.camera } else { self.microphone } }
    fn from(f: impl Fn(&str) -> bool) -> Self { Devices { microphone: f("microphone"), camera: f("camera") } }
    fn kind(self) -> &'static str {
        match (self.microphone, self.camera) {
            (true, true) => "camera_microphone",
            (false, true) => "camera",
            _ => "microphone",
        }
    }
}

/// A remembered yes. An embedded site's yes counts only inside the page it was given in.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DeviceGrant {
    top: WebOrigin,
    frame: WebOrigin,
    device: String,
}

#[derive(Clone)]
struct Pending {
    request: CaptureRequest,
    missing: Devices,
    since: Instant,
    ask: Ask,
}

/// One page's side of it.
#[derive(Clone, Default)]
pub struct PageCapture {
    ask: Option<Pending>,
    allowed: Devices,
    granted_at: Option<Instant>,
    seen: bool,
    /// Yes for this document only.
    once: Vec<DeviceGrant>,
    hidden_since: Option<Instant>,
    system_denied: Option<Devices>,
    /// An agent touched the page, or Stop was pressed, and no person has used it since.
    blocked: bool,
    /// The document an agent touched or Stop was pressed in: a remembered yes is asked again.
    tainted: bool,
    /// A person opened or used the page since an agent last did.
    person: bool,
}

impl PageCapture {
    pub fn block(&mut self) {
        self.blocked = true;
        self.tainted = true;
        self.person = false;
        self.once.clear();
        self.system_denied = None;
    }

    pub fn person_used(&mut self) {
        self.blocked = false;
        self.person = true;
    }

    /// A popup is as trusted as the page that opened it.
    pub fn inherit(&mut self, opener: &PageCapture, driven: bool) {
        self.blocked = opener.blocked || driven;
        self.tainted = opener.tainted || driven;
        self.person = opener.person && !driven;
    }

    pub fn using(&self) -> bool { self.allowed.any() }
    pub fn busy(&self) -> bool { self.using() || self.ask.is_some() }
    pub fn ask(&self) -> Option<Ask> { self.ask.as_ref().map(|a| a.ask.clone()) }
    pub fn system_denied(&self) -> Option<Devices> { self.system_denied }

    /// The native page is gone: nothing it held survives, what we know about its trust does.
    pub fn unload(&mut self) {
        *self = PageCapture { blocked: self.blocked, tainted: self.tainted, person: self.person, ..Default::default() };
    }

    fn refuse_ask(&mut self) -> Option<u64> { self.ask.take().map(|a| a.request.id) }

    fn end(&mut self) {
        self.allowed = Devices::default();
        self.granted_at = None;
        self.seen = false;
    }
}

impl PageRec {
    fn grant_capture(&mut self, wanted: Devices, now: Instant) {
        let had = self.cap.allowed;
        self.cap.allowed = Devices::from(|d| had.has(d) || wanted.has(d));
        self.cap.granted_at = Some(now);
        self.cap.seen = false;
        self.cap.system_denied = None;
        let shown = self.st.capture.unwrap_or_default();
        self.st.capture = Some(Devices::from(|d| shown.has(d) || wanted.has(d)));
    }
}

impl Proj {
    /// Only a page on screen that no agent is working in may ask or be allowed.
    fn may_capture(&self, page: &str) -> bool {
        self.page(page).is_some_and(|r| self.wants_shown(r) && r.st.driver.is_none() && !r.cap.blocked)
    }
}

impl BrowserCore {
    fn answer_all(&self, ids: impl IntoIterator<Item = u64>, allow: bool) {
        for id in ids { self.backend.capture_answer(id, allow); }
    }

    pub(super) fn capture_requested(&self, project: &str, page: &str, request: CaptureRequest) {
        let id = request.id;
        let known = self.peek(project, |p| p.page(page).is_some_and(|r| !r.restored) && p.may_capture(page)).unwrap_or(false);
        let wanted = request.devices;
        if !known || !wanted.any() || !request.top.secure() || !request.frame.secure() {
            return self.answer_all([id], false);
        }
        let can_ask = self.backend.can_ask(project);
        let saved = lock(&self.grants).get(project);
        let (mut yes, mut no) = (None, Vec::new());
        self.update(project, |p| {
            let allowed = p.may_capture(page);
            let Some(r) = p.page_mut(page).filter(|_| allowed) else { return no.push(id) };
            no.extend(r.cap.refuse_ask());
            let silent = r.cap.person && !r.cap.tainted;
            let missing = Devices::from(|d| {
                let grant = DeviceGrant { top: request.top.clone(), frame: request.frame.clone(), device: d.into() };
                wanted.has(d) && !r.cap.once.contains(&grant) && !(silent && saved.contains(&grant))
            });
            if !missing.any() {
                r.grant_capture(wanted, Instant::now());
                yes = Some(id);
            } else if can_ask {
                let embedded = request.frame != request.top;
                let ask = Ask {
                    project: project.into(), id: format!("{:016x}", rand::random::<u64>()), session: String::new(), label: String::new(),
                    host: request.frame.name(), kind: Some(missing.kind().into()), page_host: embedded.then(|| request.top.name()),
                };
                r.cap.ask = Some(Pending { request, missing, since: Instant::now(), ask });
            } else {
                no.push(id);
            }
        });
        self.answer_all(no, false);
        self.answer_all(yes, true);
    }

    /// None when the id is not a device question, so the host asks can look at it.
    pub(super) fn answer_device(&self, id: &str, choice: Choice) -> Option<()> {
        let (project, page) = lock(&self.projects).iter().find_map(|(name, p)| {
            p.pages.iter().find(|r| r.cap.ask.as_ref().is_some_and(|a| a.ask.id == id)).map(|r| (name.clone(), r.st.id.clone()))
        })?;
        let mut outcome = None;
        let mut remember = Vec::new();
        self.update(&project, |p| {
            let allowed = p.may_capture(&page) && choice != Choice::Deny;
            let Some(r) = p.page_mut(&page) else { return };
            let Some(pending) = r.cap.ask.take_if(|a| a.ask.id == id) else { return };
            outcome = Some((pending.request.id, allowed));
            if !allowed { return; }
            for device in BOTH.into_iter().filter(|d| pending.missing.has(d)) {
                let grant = DeviceGrant { top: pending.request.top.clone(), frame: pending.request.frame.clone(), device: device.into() };
                if choice == Choice::Site { remember.push(grant.clone()); }
                r.cap.once.push(grant);
            }
            r.grant_capture(pending.request.devices, Instant::now());
        });
        if !remember.is_empty() {
            let mut grants = lock(&self.grants);
            let mut list = grants.get(&project);
            for grant in remember { if !list.contains(&grant) { list.push(grant); } }
            grants.set(&project, list);
        }
        if let Some((id, allow)) = outcome { self.answer_all([id], allow); }
        Some(())
    }

    /// What WebKit says the page holds right now.
    pub(super) fn capture_level(&self, project: &str, page: &str, level: Devices) {
        enum Next { Nothing, Show, End }
        let next = self.peek(project, |p| p.page(page).filter(|r| !r.restored).map(|r| {
            let cap = &r.cap;
            // WebKit started something nobody allowed.
            if BOTH.iter().any(|d| level.has(d) && !cap.allowed.has(d)) { return Next::End; }
            if !cap.using() { return Next::Nothing; }
            if level.any() { return if cap.seen && r.st.capture == Some(level) { Next::Nothing } else { Next::Show }; }
            if cap.seen || cap.granted_at.is_none_or(|at| at.elapsed() >= START_WAIT) { Next::End } else { Next::Nothing }
        })).flatten().unwrap_or(Next::Nothing);
        match next {
            Next::Nothing => {}
            Next::Show => {
                self.update(project, |p| {
                    if let Some(r) = p.page_mut(page).filter(|r| r.cap.using()) {
                        r.cap.seen = true;
                        r.st.capture = Some(level);
                    }
                });
            }
            Next::End => self.end_capture(project, page, |_| {}),
        }
    }

    fn end_capture(&self, project: &str, page: &str, also: impl FnOnce(&mut PageCapture)) {
        self.update(project, |p| {
            if let Some(r) = p.page_mut(page) {
                r.cap.end();
                r.st.capture = None;
                also(&mut r.cap);
            }
        });
        if let Err(e) = self.backend.capture_stop(project, page) {
            let _ = crate::changes::app_log(format!("browser capture {project} {page}: {}", e.message));
        }
    }

    /// The operator's Stop. The page may not ask again until a person uses it.
    pub fn capture_stop(&self, project: &str, page: &str) {
        self.end_capture(project, page, PageCapture::block);
    }

    /// Runs with every sample of the page: unanswered questions and hidden pages run out here.
    pub(super) fn capture_tick(&self, project: &str, page: &str, now: Instant) {
        let (late, over) = {
            let mut g = lock(&self.projects);
            let Some(p) = g.get_mut(project) else { return };
            let shown = p.page(page).is_some_and(|r| p.wants_shown(r));
            let Some(r) = p.page_mut(page).filter(|r| r.cap.busy()) else { return };
            let late = r.cap.ask.as_ref().is_some_and(|a| now.saturating_duration_since(a.since) >= self.ask_timeout);
            if shown { r.cap.hidden_since = None; }
            let over = !shown && now.saturating_duration_since(*r.cap.hidden_since.get_or_insert(now)) >= self.capture_grace;
            (late, over)
        };
        if late || over { self.refuse_ask(project, page); }
        if over && self.peek(project, |p| p.page(page).is_some_and(|r| r.cap.using())).unwrap_or(false) {
            self.end_capture(project, page, |cap| { cap.once.clear(); cap.hidden_since = None; });
        }
    }

    pub(super) fn refuse_ask(&self, project: &str, page: &str) {
        if !self.peek(project, |p| p.page(page).is_some_and(|r| r.cap.ask.is_some())).unwrap_or(false) { return; }
        let mut id = None;
        self.update(project, |p| id = p.page_mut(page).and_then(|r| r.cap.refuse_ask()));
        self.answer_all(id, false);
    }

    /// A new document is in the page: the old one's question, capture and "once" went with it.
    pub(super) fn capture_new_document(&self, project: &str, page: &str) {
        self.refuse_ask(project, page);
        self.update_quiet(project, |p| {
            if let Some(r) = p.page_mut(page) {
                r.cap.end();
                r.st.capture = None;
                r.cap.once.clear();
                r.cap.system_denied = None;
                if !r.cap.blocked { r.cap.tainted = false; }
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
        if self.peek(project, |p| p.pages.iter().any(|r| r.cap.using())).unwrap_or(false) {
            return Err(BrowserError::new("held_by_user", "a page here is using the operator's microphone or camera; wait until it stops"));
        }
        Ok(())
    }

    pub(super) fn agent_touched(&self, project: &str, page: &str) {
        self.refuse_ask(project, page);
        self.update_quiet(project, |p| if let Some(r) = p.page_mut(page) { r.cap.block(); });
    }

    /// Agents can click the app's own UI, so not while it shows a device question.
    pub(super) fn gate_app_input(&self) -> BrowserResult<()> {
        *lock(&self.agent_ui) = Some(Instant::now());
        if lock(&self.projects).values().any(|p| p.pages.iter().any(|r| r.cap.ask.is_some())) {
            return Err(BrowserError::new("held_by_user", "the operator is being asked about the microphone or camera; only they can answer"));
        }
        Ok(())
    }

    pub(super) fn agent_in_ui(&self) -> bool {
        lock(&self.agent_ui).is_some_and(|at| at.elapsed() < AGENT_UI)
    }

    // ---- remembered sites --------------------------------------------------------------------

    pub(super) fn device_permissions(&self, project: &str) -> Vec<Permission> {
        lock(&self.grants).get(project).into_iter().map(|g| Permission {
            host: g.frame.name(), rule: "site".into(), page_host: (g.frame != g.top).then(|| g.top.name()), device: Some(g.device),
        }).collect()
    }

    /// Forgets the site and stops it if it is using the device now.
    pub fn device_revoke(&self, project: &str, host: &str, page_host: Option<&str>, device: &str) {
        let matches = |g: &DeviceGrant| g.device == device && g.frame.name() == host && g.top.name() == page_host.unwrap_or(host);
        {
            let mut grants = lock(&self.grants);
            let mut list = grants.get(project);
            list.retain(|g| !matches(g));
            grants.set(project, list);
        }
        let pages = self.peek(project, |p| p.pages.iter()
            .filter(|r| r.cap.using() && host_of(&r.st.url) == host_of(page_host.unwrap_or(host)))
            .map(|r| r.st.id.clone()).collect::<Vec<_>>()).unwrap_or_default();
        self.update_quiet(project, |p| for r in &mut p.pages { r.cap.once.retain(|g| !matches(g)); });
        for page in pages { self.capture_stop(project, &page); }
    }
}
