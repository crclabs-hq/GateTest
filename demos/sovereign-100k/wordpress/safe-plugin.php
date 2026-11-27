<?php
/**
 * Sovereign 10-Minute CISO Demo Fixture — Hardened WordPress Negative Control.
 * Uses authenticated wp_ajax_, check_ajax_referer(), current_user_can(),
 * absint(), and $wpdb->prepare(). MUST produce 0 findings.
 */

function acme_safe_export_users_handler() {
    check_ajax_referer('acme_export_nonce', 'security');
    if (!current_user_can('manage_options')) {
        wp_die('Forbidden', 403);
    }
    global $wpdb;
    $user_id = absint($_GET['user_id']);
    $sql = $wpdb->prepare("SELECT id, user_email FROM wp_users WHERE id = %d", $user_id);
    $wpdb->get_results($sql);
    update_option('acme_last_export_status', 'ok');
}

add_action('wp_ajax_acme_export_users', 'acme_safe_export_users_handler');
