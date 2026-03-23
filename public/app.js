document.addEventListener('DOMContentLoaded', async () => {
    const loader = document.getElementById('loader');
    const mainContent = document.getElementById('main-content');
    const container = document.getElementById('emails-container');

    try {
        const response = await fetch('/api/emails');
        
        // Handle unauthenticated user
        if (response.status === 401) {
            const data = await response.json();
            window.location.href = data.authUrl;
            return;
        }

        if (!response.ok) {
            throw new Error('Failed to fetch emails');
        }

        const data = await response.json();
        
        // Sort data: high importance first, then medium, then low
        const importanceValues = { "high": 3, "medium": 2, "low": 1 };
        data.sort((a, b) => {
            if (a.urgent_today && !b.urgent_today) return -1;
            if (!a.urgent_today && b.urgent_today) return 1;
            return (importanceValues[b.importance] || 0) - (importanceValues[a.importance] || 0);
        });

        // Display Data
        renderEmails(data, container);

        // Hide loader, show main content
        loader.classList.add('hidden');
        mainContent.classList.remove('hidden');

    } catch (error) {
        console.error("Error loading application:", error);
        loader.innerHTML = `
            <h2>Oops! Something went wrong.</h2>
            <p style="color: #ef4444; margin-top: 1rem;">${error.message}</p>
            <button onclick="window.location.reload()" style="margin-top: 2rem; padding: 0.75rem 1.5rem; background: #3b82f6; border: none; border-radius: 8px; color: white; cursor: pointer; font-family: 'Outfit'; font-weight: 500;">Try Again</button>
        `;
    }
});

function renderEmails(emails, container) {
    if (!emails || emails.length === 0) {
        container.innerHTML = `<p style="color: var(--text-muted); text-align: center;">No emails found.</p>`;
        return;
    }

    container.innerHTML = emails.map((email, index) => {
        let senderName = email.from || "Unknown";
        const match = senderName.match(/^([^<]+)/);
        if(match && match[1]) {
            senderName = match[1].trim();
        }

        const delay = index * 0.1;
        const importance = (email.importance || 'low').toLowerCase();
        
        // Parse and format the date
        let formattedDate = '';
        if (email.date && email.date !== 'Unknown') {
            const dateObj = new Date(email.date);
            if (!isNaN(dateObj.getTime())) {
                formattedDate = dateObj.toLocaleDateString(undefined, {
                    month: 'short', day: 'numeric', year: 'numeric'
                }) + ' &bull; ' + dateObj.toLocaleTimeString(undefined, {
                    hour: 'numeric', minute: '2-digit'
                });
            } else {
                formattedDate = escapeHtml(email.date);
            }
        }
        
        // Construct Badges HTML
        let badgesHtml = '';
        if (email.urgent_today) {
            badgesHtml += `<span class="badge urgent">Urgent Today</span>`;
        }
        badgesHtml += `<span class="badge ${importance}">${importance}</span>`;
        
        if (email.action) {
            badgesHtml += `<span class="badge action">Action: ${escapeHtml(email.action)}</span>`;
        }

        return `
            <div class="email-card" data-importance="${importance}" style="animation: slideUp 0.5s cubic-bezier(0.16, 1, 0.3, 1) ${delay}s both;">
                <div class="card-header">
                    <div class="header-info">
                        <div class="email-from">${escapeHtml(senderName)}</div>
                        ${formattedDate ? `<div class="email-date">${formattedDate}</div>` : ''}
                    </div>
                    <div class="badges">
                        ${badgesHtml}
                    </div>
                </div>
                <div class="email-subject">${escapeHtml(email.subject || "No Subject")}</div>
                <div class="email-summary">
                    ${escapeHtml(email.summary || "No summary available.")}
                </div>
                ${email.reason ? `<div class="email-reason">${escapeHtml(email.reason)}</div>` : ''}
            </div>
        `;
    }).join('');
}

function escapeHtml(unsafe) {
    if (!unsafe) return '';
    return String(unsafe)
         .replace(/&/g, "&amp;")
         .replace(/</g, "&lt;")
         .replace(/>/g, "&gt;")
         .replace(/"/g, "&quot;")
         .replace(/'/g, "&#039;");
}
