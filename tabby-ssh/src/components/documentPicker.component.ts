import { Component } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { DocumentKind, documentName } from '../session/recentDocument'

@Component({
    template: `
        <div class="modal-header"><h4>阅读远端 {{kind}}</h4></div>
        <div class="modal-body">
            <p>{{context}}</p>
            <p *ngIf="hint" class="text-warning">{{hint}}</p>
            <label class="d-block">文件（支持手输绝对路径）
                <input class="form-control" [(ngModel)]="value" (keydown.enter)="confirm($event)" autofocus>
            </label>
            <button class="btn btn-link d-block text-break" *ngFor="let p of candidates" (click)="modal.close(p)">{{p}}</button>
        </div>
        <div class="modal-footer">
            <button class="btn btn-secondary" (click)="modal.dismiss()">取消</button>
            <button class="btn btn-primary" [disabled]="!valid()" (click)="confirm()">阅读</button>
        </div>`,
})
export class DocumentPickerComponent {
    kind: DocumentKind = 'Markdown'
    candidates: string[] = []
    context = ''
    value = ''
    hint = ''
    constructor (public modal: NgbActiveModal) {}
    valid (): boolean { return documentName(this.value.trim(), this.kind) }
    confirm (event?: KeyboardEvent): void {
        if (!event?.isComposing && this.valid()) { this.modal.close(this.value.trim()) }
    }
}
