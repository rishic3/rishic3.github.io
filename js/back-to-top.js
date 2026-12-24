(function () {
    'use strict';

    document.addEventListener('DOMContentLoaded', () => {
        if (document.querySelector('.back-to-top')) return;

        const btn = document.createElement('button');
        btn.className = 'back-to-top';
        btn.innerHTML = '<span class="back-to-top-arrow" aria-hidden="true">↑</span><span class="back-to-top-label">Top</span>';
        btn.setAttribute('aria-label', 'Back to top');
        btn.addEventListener('click', () => {
            if (window.Blog?.smoothScrollTo) window.Blog.smoothScrollTo(0);
            else window.scrollTo({ top: 0, behavior: 'smooth' });
        });
        document.body.appendChild(btn);

        let ticking = false;
        window.addEventListener('scroll', () => {
            if (ticking) return;
            ticking = true;
            requestAnimationFrame(() => {
                btn.classList.toggle('visible', window.scrollY > 300);
                ticking = false;
            });
        });
    });
})();
