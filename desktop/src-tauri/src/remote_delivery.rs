//! Keep claimed phone input while herdr is late; validate its target after every wait.
use super::*;
#[path = "remote_answer.rs"]
mod answer;

fn active(execution: &ClaimExecution) -> bool {
    enabled().load(Ordering::SeqCst) && execution.waiting()
}

fn begin(execution: &ClaimExecution) -> bool {
    enabled().load(Ordering::SeqCst) && execution.begin()
}

fn cancellation_error() -> &'static str {
    if enabled().load(Ordering::SeqCst) { CLAIM_LOST }
    else { "Phone relay is off; nothing was typed." }
}

fn cancelled() -> Value {
    json!({"outcome":"not_ready", "error":cancellation_error()})
}

pub(super) async fn deliver_claimed(prompt: Value, seat: local_sessions::HerdrSeat, base: String, execution: ClaimExecution) -> Value {
    if prompt["kind"] == "control" {
        return controls::deliver(&prompt, &seat, &execution).await;
    }
    if prompt["kind"] == "crew" {
        return crew::deliver(&prompt, &seat, enabled(), &crew::LiveRunner, &execution).await;
    }
    let operation = deliver_with_check(prompt, seat, base, execution.clone(), session_check::Check::new());
    within_deadline(operation, execution).await
}

async fn within_deadline(operation: impl std::future::Future<Output = Value>, execution: ClaimExecution) -> Value {
    within_deadline_after(operation, execution, tokio::time::sleep(session_check::LIMIT)).await
}

async fn within_deadline_after(
    operation: impl std::future::Future<Output = Value>, execution: ClaimExecution,
    deadline: impl std::future::Future<Output = ()>,
) -> Value {
    tokio::pin!(operation);
    tokio::select! {
        result = &mut operation => result,
        _ = deadline => {
            if execution.cancel_before_start() {
                json!({"outcome":"not_ready", "error":session_check::BUSY})
            } else {
                // Bytes may already be on their way. Wait for the receipt, never report "nothing sent".
                operation.await
            }
        }
    }
}

async fn deliver_with_check(
    prompt: Value, seat: local_sessions::HerdrSeat, base: String,
    execution: ClaimExecution, check: session_check::Check,
) -> Value {
    let bound_seat = seat.clone();
    let expected = prompt["session"].as_str().unwrap_or_default().to_string();
    let worker = execution.clone();
    let found = tokio::task::spawn_blocking(move || {
        check.find(&bound_seat.surface, || {
            chat::ChatBinding::resolve(&bound_seat.project, &bound_seat.agent, None)
                .filter(|b| b.matches_request(&bound_seat.project, &bound_seat.surface, Some(&expected)))
        }, || active(&worker))
    }).await.unwrap_or(session_check::Found::Unknown);
    let binding = match found {
        session_check::Found::Here(binding) => binding,
        session_check::Found::Gone => return prompt_result(panes::prompt_delivery(Ok(herdr::PromptOutcome::NoAgent))),
        session_check::Found::Changed => return json!({"outcome":"not_ready", "error":"The session changed; refresh before sending."}),
        session_check::Found::Unknown => return json!({"outcome":"not_ready", "error":session_check::BUSY}),
        session_check::Found::Cancelled => return cancelled(),
    };
    if prompt["kind"] == "answer" {
        return answer_claimed(prompt, seat, binding, execution, check).await;
    }
    let dir = attachments_dir(&prompt_project(&prompt));
    deliver_prompt_claimed(&LiveFetcher { base }, prompt, seat, &dir,
        move |surface, text| async move {
            tokio::task::spawn_blocking(move || {
                message_ready(
                    || check.find(&surface, || binding.current().then_some(()), || active(&execution)),
                    || still_hosted_surface(&surface), || begin(&execution),
                    || panes::for_phone(panes::deliver_prompt(&surface, &text)),
                )
            }).await.unwrap_or_else(worker_failed)
        }).await
}

fn message_ready(
    current: impl FnOnce() -> session_check::Found<()>, hosted: impl FnOnce() -> bool,
    begin: impl FnOnce() -> bool, send: impl FnOnce() -> panes::PromptDelivery,
) -> panes::PromptDelivery {
    if let Some(refusal) = message_refusal(current()) { return refusal; }
    if !hosted() { return panes::prompt_delivery(Ok(herdr::PromptOutcome::NoAgent)); }
    if !begin() {
        return panes::PromptDelivery { outcome: "not_ready", error: Some("Phone delivery was cancelled; nothing was typed.".into()) };
    }
    send()
}

fn message_refusal(found: session_check::Found<()>) -> Option<panes::PromptDelivery> {
    let error = match found {
        session_check::Found::Here(()) => return None,
        session_check::Found::Gone => return Some(panes::prompt_delivery(Ok(herdr::PromptOutcome::NoAgent))),
        session_check::Found::Changed => "The session changed; refresh before sending.",
        session_check::Found::Unknown => session_check::BUSY,
        session_check::Found::Cancelled => "Phone delivery was cancelled; nothing was typed.",
    };
    Some(panes::PromptDelivery { outcome: "not_ready", error: Some(error.into()) })
}

fn worker_failed(error: tokio::task::JoinError) -> panes::PromptDelivery {
    panes::PromptDelivery { outcome: "stalled", error: Some(error.to_string()) }
}

async fn answer_claimed(
    prompt: Value, seat: local_sessions::HerdrSeat, binding: chat::ChatBinding,
    execution: ClaimExecution, check: session_check::Check,
) -> Value {
    if binding.agent != "claude" {
        return json!({"outcome":"not_ready", "error":"Answer this prompt in the session's terminal on the Mac."});
    }
    let result = tokio::task::spawn_blocking(move || {
        answer::answer_ready(&prompt, &seat.surface, &execution, &check, || {
            check.still(&seat.surface, || binding.current(), || active(&execution))
                .map_err(|error| panes::PromptDelivery { outcome: "not_ready", error: Some(error) })?;
            if !still_hosted(&seat) {
                return Err(panes::prompt_delivery(Ok(herdr::PromptOutcome::NoAgent)));
            }
            Ok(())
        })
    }).await.unwrap_or_else(worker_failed);
    prompt_result(result)
}

#[cfg(test)]
#[path = "remote_delivery_tests.rs"]
mod tests;
