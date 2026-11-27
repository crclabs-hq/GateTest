<?php
/**
 * Sovereign 10-Minute CISO Demo Fixture — Vulnerable WordPress Plugin.
 * Intentional flaws:
 *   1. Unauthenticated wp_ajax_nopriv_ state mutation (no nonce or capability check)
 *   2. Multi-line $wpdb->query SQL injection from $_GET['user_id']
 */

function acme_export_users_handler() {
    global $wpdb;
    $user_id = $_GET['user_id'];
    $wpdb->query("DELETE FROM wp_acme_exports WHERE user_id = " . $user_id);
    update_option('acme_last_export_user', 'anonymous');
}

add_action('wp_ajax_nopriv_export_users', 'acme_export_users_handler');
