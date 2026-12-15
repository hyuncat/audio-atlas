import {planLabels, type Plan} from './filter-plan';

export class QueryProgress {
  private readonly details = document.querySelector<HTMLDetailsElement>('#query-progress')!;
  private readonly heading = this.details.querySelector('summary span')!;
  private readonly steps = this.details.querySelector('ol')!;
  private readonly status = document.getElementById('query-status')!;

  start() {
    this.details.hidden = false;
    this.details.open = true;
    this.details.dataset.running = '';
    this.status.classList.add('sr-only');
    this.heading.textContent = 'Parsing your query…';
    this.step('Check built-in filters');
  }

  step(label: string) {
    if (!this.details.hasAttribute('data-running')) return;
    const item = document.createElement('li');
    item.textContent = label;
    this.steps.lastElementChild?.removeAttribute('aria-current');
    item.setAttribute('aria-current', 'step');
    this.steps.append(item);
    this.status.textContent = label;
  }

  retrieve(dataset: string, plan?: Plan) {
    if (this.details.hidden) {
      this.status.textContent = 'Searching passages…';
      return;
    }
    this.heading.textContent = 'Retrieving results…';
    this.step('Search ' + dataset);
    if (plan) {
      const criteria = document.createElement('small');
      criteria.textContent = planLabels(plan).join(' · ');
      this.steps.lastElementChild!.append(criteria);
    }
  }

  finish(message: string) {
    if (!this.details.hidden) {
      this.steps.lastElementChild?.removeAttribute('aria-current');
      delete this.details.dataset.running;
      this.heading.textContent = 'Search complete';
      this.details.open = false;
    }
    this.status.classList.remove('sr-only');
    this.status.textContent = message;
  }

  clear(message: string) {
    this.details.hidden = true;
    this.details.open = false;
    delete this.details.dataset.running;
    this.steps.replaceChildren();
    this.status.classList.remove('sr-only');
    this.status.textContent = message;
  }
}
